// The phone's side of the key box protocol. The format is described in
// firmware/lib/keybox_core/protocol.h.
import { bytesOf, connectGatt, describe, sleep, withTimeout, writeWithResponse } from './util.js?v=4';

export const SERVICE = '7b1e0001-6c3f-4d0a-9a52-67656f6d6331';
const CHALLENGE = '7b1e0002-6c3f-4d0a-9a52-67656f6d6331';
const COMMAND = '7b1e0003-6c3f-4d0a-9a52-67656f6d6331';
const RESULT = '7b1e0004-6c3f-4d0a-9a52-67656f6d6331';

export const Command = { Lock: 1, Unlock: 2, Trunk: 3, HoldLock: 4 };
export const Status = { Done: 0, Denied: 1, Busy: 2, Unsupported: 3 };

const VERSION = 1;
const MAC_LENGTH = 16;
const ascii = new TextEncoder();

/** Accepts the code as printed by the box, with or without dashes and spaces. */
export function parsePairingCode(text) {
  const hex = text.replace(/[\s\-\u2010-\u2015]/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}

/** The browser keeps the key and signs with it, but will not hand it out again. */
export const importKey = (bytes) =>
  crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

async function mac(key, tag, fields, challenge) {
  const message = new Uint8Array([...ascii.encode(tag), ...fields, ...challenge]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message)).slice(0, MAC_LENGTH);
}

export async function buildCommand(key, command, challenge) {
  const fields = [VERSION, command];
  return new Uint8Array([...fields, ...await mac(key, 'GCK1:cmd', fields, challenge)]);
}

/** Null when the frame was not signed by our box for this very command. */
export async function readResult(key, frame, command, challenge) {
  if (frame.length !== 3 + MAC_LENGTH || frame[0] !== VERSION || frame[1] !== command) return null;
  const want = await mac(key, 'GCK1:res', frame.slice(0, 3), challenge);
  return want.every((b, i) => b === frame[3 + i]) ? frame[2] : null;
}

/** Finds a characteristic even in browsers that report ids in capitals. */
async function find(service, id) {
  try {
    return await service.getCharacteristic(id);
  } catch (e) {
    const all = await service.getCharacteristics();
    const match = all.find((c) => c.uuid.toLowerCase() === id);
    if (!match) throw e;
    return match;
  }
}

/**
 * One key box, chosen once per visit in the browser's Bluetooth list.
 * press() returns { kind: 'pressed' | 'notSent' | 'unknown', reason? }.
 *
 * It only uses connect, read and write. Notifications would save a little time,
 * but they are the least reliable part of Bluetooth in iPhone browsers.
 */
export class KeyBox {
  constructor(device, log = () => {}) {
    this.device = device;
    this.log = log;
    this.onStep = () => {};
  }

  static async choose(bluetooth, log) {
    return new KeyBox(await bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] }), log);
  }

  async #step(name, ms, action) {
    this.onStep(name);
    const start = Date.now();
    try {
      const value = await withTimeout(action(), ms, `Stopped at "${name}": no answer.`);
      this.log(`box: ${name}, ok after ${Date.now() - start} ms`);
      return value;
    } catch (e) {
      this.log(`box: ${name}, FAILED after ${Date.now() - start} ms: ${describe(e)}`);
      throw e instanceof Error ? e : new Error(describe(e));
    }
  }

  /** The box hangs up after 20 idle seconds, so connect again when needed. */
  async connect() {
    if (this.device.gatt.connected && this.chars) return;
    this.chars = null;
    try {
      const server = await this.#step('Connecting', 20_000, () => connectGatt(this.device, this.log));
      await sleep(300); // iPhones need a moment before the box's services can be looked up
      const service = await this.#step('Finding the key box service', 12_000, () => server.getPrimaryService(SERVICE));
      const chars = {};
      for (const [name, id] of Object.entries({ challenge: CHALLENGE, command: COMMAND, result: RESULT })) {
        chars[name] = await this.#step(`Preparing ${name}`, 8_000, () => find(service, id));
      }
      this.chars = chars;
    } catch (e) {
      this.disconnect(); // iPhones would otherwise keep trying to connect forever
      throw e;
    }
  }

  disconnect() {
    this.chars = null;
    try { this.device.gatt.disconnect(); } catch { /* already gone */ }
  }

  /** Asks for the result until it belongs to this press. */
  async #answer(key, command, challenge, deadline) {
    while (Date.now() < deadline) {
      await sleep(300);
      const frame = bytesOf(await this.chars.result.readValue());
      const status = await readResult(key, frame, command, challenge);
      if (status !== null) return status;
      // A box with a different key signs its refusal with that key.
      if (frame[1] === command && frame[2] === Status.Denied) return 'wrongKey';
      // Otherwise it is still pressing, or this is the end of an earlier press.
    }
    throw new Error('No confirmation');
  }

  async press(command, key, answerMs = 12_000) {
    let sent = false;
    try {
      await this.connect();
      const challenge = bytesOf(await this.#step('Asking for a challenge', 5_000, () => this.chars.challenge.readValue()));
      if (challenge.length !== 16) throw new Error('The key box sent bad data.');
      const frame = await buildCommand(key, command, challenge);

      const status = await this.#step('Pressing the button', answerMs, async () => {
        sent = true; // from here on we never claim that nothing happened
        await writeWithResponse(this.chars.command, frame);
        return this.#answer(key, command, challenge, Date.now() + answerMs);
      });

      switch (status) {
        case Status.Done: return { kind: 'pressed' };
        case Status.Busy: return { kind: 'notSent', reason: 'The key box is busy. Try again in a moment.' };
        case Status.Unsupported: return { kind: 'notSent', reason: 'The key box needs newer firmware.' };
        case Status.Denied: return { kind: 'notSent', reason: 'The key box refused the command. Try again.' };
        default: return { kind: 'notSent', reason: 'The key box refused. Check the pairing code.' };
      }
    } catch (e) {
      this.disconnect();
      return sent ? { kind: 'unknown' } : { kind: 'notSent', reason: e.message || 'Could not reach the key box.' };
    }
  }
}
