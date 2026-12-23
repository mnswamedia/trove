/**
 * Device storage. The name and the media and lyrics stores come from the first version of the app,
 * so songs that were already downloaded keep working.
 *
 * kv          library, playlists, account
 * media_blobs {path, blob}            the files
 * media_info  {path, size, usedAt, pinned}   small, so listing and clean-up never read the files
 * lyrics      {path: "<path>::<engine>", data}
 */
let connection = null;

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function open() {
  connection ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("TroveMediaStorage", 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      const has = (name) => db.objectStoreNames.contains(name);
      if (has("thumbnails")) db.deleteObjectStore("thumbnails");
      if (!has("kv")) db.createObjectStore("kv");
      if (!has("lyrics")) db.createObjectStore("lyrics", { keyPath: "path" });
      if (!has("media_blobs")) db.createObjectStore("media_blobs", { keyPath: "path" });
      if (!has("media_info")) {
        const info = db.createObjectStore("media_info", { keyPath: "path" });
        request.transaction.objectStore("media_blobs").openCursor().onsuccess = ({ target }) => {
          const cursor = target.result;
          if (!cursor) return;
          const { path, blob, cachedAt } = cursor.value;
          info.put({ path, size: blob?.size || 0, usedAt: cachedAt || Date.now(), pinned: true });
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { connection = null; };
      db.onversionchange = () => { db.close(); connection = null; };
      resolve(db);
    };
    request.onerror = () => { connection = null; reject(request.error); };
  });
  return connection;
}

/** Runs `work(store, ...)` in one transaction and waits until it is saved. */
export async function transact(names, mode, work, retry = true) {
  const list = [names].flat();
  let tx;
  try {
    tx = (await open()).transaction(list, mode);
  } catch (err) {
    if (!retry || err?.name !== "InvalidStateError") throw err; // the browser closed the connection
    connection = null;
    return transact(names, mode, work, false);
  }
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("Storage failed"));
  });
  const results = await Promise.all([finished, work(...list.map((name) => tx.objectStore(name)))]);
  return results[1];
}

export const get = (store, key) => transact(store, "readonly", (s) => done(s.get(key)));
export const getAll = (store) => transact(store, "readonly", (s) => done(s.getAll()));
export const put = (store, value, key) => transact(store, "readwrite", (s) => { s.put(value, key); });
export const remove = (store, key) => transact(store, "readwrite", (s) => { s.delete(key); });
export const clear = (store) => transact(store, "readwrite", (s) => { s.clear(); });
