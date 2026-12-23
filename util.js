/** Rejects with `message` if `promise` takes longer than `ms`. */
export function withTimeout(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Words for anything a browser may throw: some iPhone ones reject with plain text or odd objects. */
export function describe(e) {
  if (e === undefined || e === null || e === '') return 'no reason given';
  if (typeof e !== 'object') return String(e);
  if (e.message) return e.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e.message;
  const fields = Object.getOwnPropertyNames(e).map((k) => `${k}=${String(e[k])}`).join(', ');
  return fields || String(e);
}

/** Connects, trying again when the phone refuses straight away, which often passes. */
export async function connectGatt(device, log, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const server = await device.gatt.connect();
      return server ?? device.gatt;
    } catch (e) {
      log(`connect attempt ${attempt} refused: ${describe(e)}`);
      if (attempt === tries) throw new Error(`The phone refused the connection (${describe(e)}).`);
      await sleep(1000 * attempt);
    }
  }
}

/** The bytes a Bluetooth read or notification delivered. */
export const bytesOf = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();

/** Older iPhone Bluetooth browsers only know writeValue. */
export const writeWithResponse = (c, data) =>
  c.writeValueWithResponse ? c.writeValueWithResponse(data) : c.writeValue(data);
