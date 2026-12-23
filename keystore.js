// Keeps the pairing key in this browser. What is stored is a key object that
// can sign but not be exported, so not even this page can read the code back.
const run = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function store(mode) {
  const open = indexedDB.open('geometry-c', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('keys');
  const db = await run(open);
  return db.transaction('keys', mode).objectStore('keys');
}

export const loadKey = async () => (await run((await store('readonly')).get('keybox'))) ?? null;
export const saveKey = async (key) => run((await store('readwrite')).put(key, 'keybox'));
export const forgetKey = async () => run((await store('readwrite')).delete('keybox'));
