/** Rejects with `message` if `promise` takes longer than `ms`. */
export function withTimeout(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The bytes a Bluetooth read or notification delivered. */
export const bytesOf = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();

/** Older iPhone Bluetooth browsers only know writeValue. */
export const writeWithResponse = (c, data) =>
  c.writeValueWithResponse ? c.writeValueWithResponse(data) : c.writeValue(data);
