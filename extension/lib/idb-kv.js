/**
 * Large-document KV. Separate from pagelens-fs (library handle) and TTS refs.
 * Missing IndexedDB: get → undefined, set → false, delete → no-op. Never throws.
 */

import { debugLog } from "./debug-log.js";

function logWriteFailed(op, extra) {
  debugLog("storage.write_failed", {
    level: "error",
    component: "storage",
    errorCode: "STORAGE_WRITE_FAILED",
    op,
    ...extra,
  });
}

export const DATA_DB = "pagelens-data";
export const DATA_STORE = "kv";
export const DATA_VERSION = 1;

let cachedIdb;
let dbPromise;

export function idbAvailable() {
  return Boolean(globalThis.indexedDB);
}

function openDb() {
  const idb = globalThis.indexedDB;
  if (cachedIdb !== idb) {
    void dbPromise?.then(db => db.close()).catch(() => {});
    cachedIdb = idb;
    dbPromise = undefined;
  }
  if (dbPromise) return dbPromise;
  const opening = new Promise((resolve, reject) => {
    const req = idb.open(DATA_DB, DATA_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DATA_STORE)) db.createObjectStore(DATA_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      const invalidate = () => {
        if (dbPromise === opening) dbPromise = undefined;
        db.close();
      };
      db.onversionchange = invalidate;
      if ("onclose" in db) db.onclose = invalidate;
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error("打开存储失败"));
  });
  dbPromise = opening;
  void opening.catch(() => {
    if (dbPromise === opening) dbPromise = undefined;
  });
  return opening;
}

function prefixRange(prefix) {
  if (!prefix) return undefined;
  let last = prefix.length - 1;
  while (last >= 0 && prefix.charCodeAt(last) === 0xffff) last--;
  if (last < 0) return IDBKeyRange.lowerBound?.(prefix);
  const upper = prefix.slice(0, last) + String.fromCharCode(prefix.charCodeAt(last) + 1);
  return IDBKeyRange.bound(prefix, upper, false, true);
}

export async function idbGet(key) {
  if (!idbAvailable()) return undefined;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DATA_STORE, "readonly");
      const req = tx.objectStore(DATA_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return undefined;
  }
}

export async function idbGetAll(keys) {
  const out = {};
  for (const key of keys || []) {
    const value = await idbGet(key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export async function idbSet(key, value) {
  if (!idbAvailable()) return false;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DATA_STORE, "readwrite");
      tx.objectStore(DATA_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch (err) {
    const errorName = err?.name ? String(err.name).slice(0, 80) : undefined;
    const isQuota = errorName === "QuotaExceededError" || /quota/i.test(errorName || "");
    logWriteFailed("set", {
      key: typeof key === "string" ? key.slice(0, 120) : undefined,
      errorCode: isQuota ? "QUOTA_EXCEEDED" : "STORAGE_WRITE_FAILED",
      ...(errorName ? { errorName } : {}),
    });
    return false;
  }
}

export async function idbSetAll(entries) {
  const keys = Object.keys(entries || {});
  if (!keys.length) return true;
  if (!idbAvailable()) return false;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DATA_STORE, "readwrite");
      const store = tx.objectStore(DATA_STORE);
      for (const key of keys) store.put(entries[key], key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch (err) {
    const errorName = err?.name ? String(err.name).slice(0, 80) : undefined;
    const isQuota = errorName === "QuotaExceededError" || /quota/i.test(errorName || "");
    logWriteFailed("setAll", {
      count: keys.length,
      errorCode: isQuota ? "QUOTA_EXCEEDED" : "STORAGE_WRITE_FAILED",
      ...(errorName ? { errorName } : {}),
    });
    return false;
  }
}

export async function idbDel(keys) {
  const list = [].concat(keys).filter(Boolean);
  if (!list.length || !idbAvailable()) return false;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DATA_STORE, "readwrite");
      const store = tx.objectStore(DATA_STORE);
      for (const key of list) store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function idbListKeys(prefix, { throwOnError = false } = {}) {
  if (!idbAvailable()) {
    if (throwOnError) throw new Error("当前环境没有 IndexedDB。");
    return [];
  }
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DATA_STORE, "readonly");
      const req = tx.objectStore(DATA_STORE).getAllKeys(prefixRange(prefix));
      req.onsuccess = () => resolve((req.result || []).filter(key => !prefix || String(key).startsWith(prefix)));
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

/** Visit one value at a time. Return false to stop. A writable scan supplies a synchronous remove callback. */
export async function idbIterate(prefix, visitor, { writable = false } = {}) {
  if (!idbAvailable()) return false;
  try {
    const db = await openDb();
    const tx = db.transaction(DATA_STORE, writable ? "readwrite" : "readonly");
    const store = tx.objectStore(DATA_STORE);
    if (typeof store.openCursor !== "function") {
      for (const key of await idbListKeys(prefix)) {
        const value = await idbGet(key);
        if (value === undefined) continue;
        let remove = false;
        const keepGoing = visitor({ key, value }, writable ? () => { remove = true; } : undefined);
        if (remove && !await idbDel(key)) return false;
        if (keepGoing === false) break;
      }
      return true;
    }

    return await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () => reject(tx.error);
      const req = store.openCursor(prefixRange(prefix));
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        try {
          const { key, value } = cursor;
          if ((!prefix || String(key).startsWith(prefix))
              && visitor({ key, value }, writable ? () => cursor.delete() : undefined) === false) return;
          cursor.continue();
        } catch (error) {
          reject(error);
          tx.abort();
        }
      };
    });
  } catch {
    return false;
  }
}

export async function idbDeletePrefix(prefix) {
  const keys = await idbListKeys(prefix);
  return await idbDel(keys) ? keys.length : 0;
}

/** Read one namespace in a single transaction without scanning media blobs. */
export async function idbValuesWithPrefix(prefix) {
  if (!idbAvailable()) return [];
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const store = db.transaction(DATA_STORE, "readonly").objectStore(DATA_STORE);
    const req = store.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
