// The phone's side of the key box protocol. The format is described in
// firmware/lib/keybox_core/protocol.h.
import { bytesOf, withTimeout, writeWithResponse } from './util.js';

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

/**
 * One key box, chosen once per visit in the browser's Bluetooth list.
 * press() returns { kind: 'pressed' | 'notSent' | 'unknown', reason? }.
 */
export class KeyBox {
  constructor(device) { this.device = device; }

  static async choose(bluetooth) {
    return new KeyBox(await bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] }));
  }

  /** The box hangs up after 20 idle seconds, so connect again when needed. */
  async connect() {
    if (this.device.gatt.connected && this.chars) return;
    this.chars = null;
    try {
      this.chars = await withTimeout(this.#open(), 10_000, 'Key box not found. Get closer to the car.');
    } catch (e) {
      this.disconnect(); // iPhones would otherwise keep trying to connect forever
      throw e;
    }
  }

  async #open() {
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE);
    const challenge = await service.getCharacteristic(CHALLENGE);
    const command = await service.getCharacteristic(COMMAND);
    const result = await service.getCharacteristic(RESULT);
    await result.startNotifications();
    return { challenge, command, result };
  }

  disconnect() {
    this.chars = null;
    try { this.device.gatt.disconnect(); } catch { /* already gone */ }
  }

  async press(command, key, answerMs = 12_000) {
    let sent = false;
    let onResult;
    let result;
    try {
      await this.connect();
      result = this.chars.result;
      const challenge = bytesOf(await withTimeout(this.chars.challenge.readValue(), 5_000, 'The key box stopped answering.'));
      if (challenge.length !== 16) throw new Error('The key box sent bad data.');
      const frame = await buildCommand(key, command, challenge);

      const answer = new Promise((resolve) => {
        onResult = async (event) => {
          const bytes = bytesOf(event.target.value);
          const status = await readResult(key, bytes, command, challenge);
          if (status !== null) resolve(status);
          // A box with a different key signs its refusal with that key.
          else if (bytes[1] === command && bytes[2] === Status.Denied) resolve('wrongKey');
          // Anything else is a late answer to an earlier press: keep waiting.
        };
        result.addEventListener('characteristicvaluechanged', onResult);
      });
      sent = true; // from here on we never claim that nothing happened
      const status = await withTimeout(
        writeWithResponse(this.chars.command, frame).then(() => answer), answerMs, 'No confirmation');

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
    } finally {
      if (onResult) result.removeEventListener('characteristicvaluechanged', onResult);
    }
  }
}
