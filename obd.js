// Reads battery values through a Bluetooth LE, ELM327-style OBD adapter.
//
// Read-only by design: the only request sent to the car is UDS service 0x22
// (read a value). Nothing here can write settings, clear faults or move anything.
import { bytesOf, connectGatt, sleep, withTimeout, writeWithResponse } from './util.js?v=4';

// ------------------------------------------------------------------ answers

const hexBytes = (hex) => (hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16));

/** Turns the adapter's text for a "22 <did>" request into {data} | {refused} | {silent} | {error}. */
export function parseAnswer(raw, did) {
  const lines = raw.toUpperCase().split(/[\r\n]+/).map((l) => l.replace(/[\s>\0]/g, '')).filter(Boolean);
  if (!lines.length || lines.includes('NODATA')) return { silent: true };

  const messages = [];
  let expected = 0;
  let parts = '';
  for (const line of lines) {
    const part = /^[0-9A-F]:([0-9A-F]*)$/.exec(line);
    if (part) parts += part[1];
    else if (/^[0-9A-F]{3}$/.test(line)) expected = parseInt(line, 16);
    else if (/^([0-9A-F]{2})+$/.test(line)) messages.push(hexBytes(line));
  }
  if (expected > 0) {
    const bytes = hexBytes(parts);
    if (bytes.length < expected) return { error: 'Incomplete answer' };
    messages.push(bytes.slice(0, expected));
  }

  const data = messages.find((m) => m.length > 3 && m[0] === 0x62 && m[1] === did >> 8 && m[2] === (did & 0xff));
  if (data) return { data: data.slice(3) };
  // 0x78 means "still working on it"; it is not a refusal.
  const refusal = messages.find((m) => m.length >= 3 && m[0] === 0x7f && m[1] === 0x22 && m[2] !== 0x78);
  if (refusal) return { refused: refusal[2] };
  return { error: messages.length ? 'Unexpected answer' : lines[0].slice(0, 40) };
}

// ----------------------------------------------------------- battery values
// Value numbers and scaling were worked out by the open-source Battery-Emulator
// project on batteries removed from cars: github.com/dalathegreat/Battery-Emulator
// Whether the car passes these requests on from its OBD port is not confirmed.

const u16 = (b) => (b.length >= 2 ? b[0] * 256 + b[1] : NaN);
const within = (n, low, high) => (n >= low && n <= high ? n : null);
const tenths = (n) => (n === null ? null : n / 10);

const VALUES = [
  { did: 0x4b35, read: (b) => ({ charge: tenths(within(u16(b), 0, 1000)) }) },
  // The offset of 30 is the source project's best guess, so these are approximate.
  { did: 0x4b0f, read: (b) => ({ temperatures: b.slice(0, 6).filter((t) => t !== 0xff).map((t) => t - 30) }) },
  { did: 0x4b07, read: (b) => ({ cells: within(b[0], 60, 150) }) },
  { did: 0x4b3e, read: (b) => ({ weakestAh: tenths(within(u16(b), 500, 3000)) }) },
  { did: 0x4b3d, read: (b) => ({ strongestAh: tenths(within(u16(b), 500, 3000)) }) },
];

export const NO_READING = Object.freeze({
  charge: null, temperatures: [], cells: null, weakestAh: null, strongestAh: null, auxVolts: null,
});

export const hasBatteryData = (r) => r.charge !== null || r.temperatures.length > 0 || r.cells !== null;

// --------------------------------------------------------------- the adapter

/** `send(line, timeoutMs)` returns everything the adapter says up to its ">" prompt. */
export class ElmSession {
  constructor(send, log = () => {}) {
    this.exchange = async (line, ms) => {
      log(`> ${line}`);
      const answer = await send(line, ms);
      log(`< ${answer.trim().replace(/[\r\n]+/g, ' | ')}`);
      return answer;
    };
  }

  async start() {
    if (!(await this.exchange('ATZ', 4000)).trim()) throw new Error('The adapter did not answer.');
    // Plain output, then CAN 11-bit 500 kbit/s on OBD pins 6 and 14. The ATFC
    // lines are flow control, needed for answers longer than one CAN message.
    for (const line of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATSP6', 'ATCAF1', 'ATSTFF', 'ATSH7E2', 'ATCRA7EA',
      'ATFCSH7E2', 'ATFCSD300000', 'ATFCSM1']) {
      if (!(await this.exchange(line, 1500)).includes('OK')) {
        throw new Error(`The adapter does not support ${line}. It may be a poor ELM327 copy.`);
      }
    }
  }

  /** Reads everything once: { reading, last }, where `last` explains a missing answer. */
  async readAll() {
    const volts = /\d{1,2}\.\d+/.exec(await this.exchange('ATRV', 1500));
    let reading = { ...NO_READING, auxVolts: volts ? Number(volts[0]) : null };
    let last = { silent: true };
    for (const [i, value] of VALUES.entries()) {
      const request = `22${value.did.toString(16).toUpperCase()}`;
      last = parseAnswer(await this.exchange(request, 5000), value.did);
      if (last.data) reading = { ...reading, ...value.read(last.data) };
      // No point in asking four more times if nobody is listening.
      else if (i === 0 && last.refused === undefined) break;
    }
    return { reading, last };
  }
}

export function explain(answer) {
  if (answer.refused !== undefined) {
    return `The car refused the request (code ${answer.refused.toString(16).toUpperCase().padStart(2, '0')}).`;
  }
  if (answer.error) return `The adapter reported: ${answer.error}`;
  return 'No answer from the battery computer. Turn the car on and wait a few seconds.';
}

// Serial-port style services used by common Bluetooth LE adapters.
const short = (id) => `0000${id}-0000-1000-8000-00805f9b34fb`;
const SERIAL_SERVICES = [
  short('fff0'), // OBDLink CX, Veepeak BLE and many others
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // vLinker
  short('18f0'),
  short('ffe0'),
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
];

const ADAPTER_NAMES = ['OBD', 'vLinker', 'VEEPEAK', 'Veepeak', 'IOS-Vlink', 'Vgate', 'V-LINK', 'LELink', 'ELM'];

export class ObdAdapter {
  constructor(device, log = () => {}) {
    this.device = device;
    this.log = log;
  }

  /** Lists only likely adapters; `showAll` is for one that announces neither a known service nor name. */
  static async choose(bluetooth, log, showAll = false) {
    const which = showAll ? { acceptAllDevices: true } : {
      filters: [...SERIAL_SERVICES.map((id) => ({ services: [id] })), ...ADAPTER_NAMES.map((namePrefix) => ({ namePrefix }))],
    };
    return new ObdAdapter(await bluetooth.requestDevice({ ...which, optionalServices: SERIAL_SERVICES }), log);
  }

  /** Returns the `send` function for an ElmSession. */
  async connect() {
    try {
      return await withTimeout(this.#open(), 20_000, 'Could not connect to the adapter. Is it plugged in and nearby?');
    } catch (e) {
      this.disconnect();
      throw e;
    }
  }

  async #open() {
    const server = await connectGatt(this.device, this.log);
    await sleep(300); // iPhones need a moment before services can be looked up
    let service;
    for (const id of SERIAL_SERVICES) {
      try { service = await server.getPrimaryService(id); break; } catch { /* try the next one */ }
      if (!server.connected) throw new Error('The adapter disconnected.');
    }
    if (!service) throw new Error('This device is not a supported Bluetooth LE OBD adapter.');

    const chars = await service.getCharacteristics();
    const output = chars.find((c) => c.properties.notify || c.properties.indicate);
    const writable = chars.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
    const input = writable.find((c) => c !== output) ?? writable[0];
    if (!output || !input) throw new Error('This device is not a supported Bluetooth LE OBD adapter.');

    let text = '';
    let gotPrompt = () => {};
    output.addEventListener('characteristicvaluechanged', (event) => {
      text += String.fromCharCode(...bytesOf(event.target.value));
      if (text.includes('>')) gotPrompt();
    });
    await output.startNotifications();

    return async (line, ms) => {
      text = ''; // drop leftovers of a late answer
      const prompt = new Promise((resolve) => { gotPrompt = resolve; });
      const data = Uint8Array.from(`${line}\r`, (c) => c.charCodeAt(0));
      const write = input.properties.write || !input.writeValueWithoutResponse
        ? writeWithResponse(input, data) : input.writeValueWithoutResponse(data);
      await withTimeout(write.then(() => prompt), ms, 'The adapter stopped answering.');
      return text.slice(0, text.indexOf('>'));
    };
  }

  disconnect() {
    try { this.device.gatt.disconnect(); } catch { /* already gone */ }
  }
}
