/**
 * Where the routed matrix is kept between runs (14.12.2026).
 *
 * The matrix of a month that never repeats an address grows with the month (a ride
 * uses two addresses, so a long month routes thousands of points), a few megabytes in
 * the compact form, which does not fit the 5 MB the browser gives `localStorage` for
 * the whole origin. It lives in
 * IndexedDB instead, one record per city pool, under the same key as before.
 *
 * Where IndexedDB is not available (a private window that refuses it, a test)
 * the store is the page's memory: the matrix is computed again on the next
 * visit, never written to `localStorage`, which would bring the ceiling back.
 */
export interface MatrixStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export function createMemoryMatrixStore(): MatrixStore {
  const map = new Map<string, string>();
  return {
    get: async key => map.get(key) ?? null,
    set: async (key, value) => { map.set(key, value); },
    remove: async key => { map.delete(key); },
    keys: async () => [...map.keys()],
  };
}

const DB_NAME = 'el-professor-simulator';
const STORE = 'matrix';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(DB_NAME, 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(STORE); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('indexeddb_blocked'));
  });
}

/** An IndexedDB-backed store; every call that fails is reported to the caller, which treats it as "not kept". */
export function createIndexedDbMatrixStore(factory: IDBFactory): MatrixStore {
  let opened: Promise<IDBDatabase> | null = null;
  const db = () => (opened ??= openDatabase(factory));
  const run = async <T>(mode: IDBTransactionMode, use: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await db();
    return request(use(database.transaction(STORE, mode).objectStore(STORE)));
  };
  return {
    get: async key => {
      const value = await run('readonly', s => s.get(key));
      return typeof value === 'string' ? value : null;
    },
    set: async (key, value) => { await run('readwrite', s => s.put(value, key)); },
    remove: async key => { await run('readwrite', s => s.delete(key)); },
    keys: async () => (await run('readonly', s => s.getAllKeys())).map(String),
  };
}

let sessionStore: MatrixStore | null = null;

/** IndexedDB when the browser has it, the page's memory when not; never `localStorage`. */
export function defaultMatrixStore(factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): MatrixStore {
  if (!factory) return (sessionStore ??= createMemoryMatrixStore());
  const persistent = createIndexedDbMatrixStore(factory);
  const fallback = (sessionStore ??= createMemoryMatrixStore());
  // A database that fails to open or write falls back to memory for that call.
  return {
    get: async key => { try { return (await persistent.get(key)) ?? (await fallback.get(key)); } catch { return fallback.get(key); } },
    set: async (key, value) => { try { await persistent.set(key, value); } catch { await fallback.set(key, value); } },
    remove: async key => { try { await persistent.remove(key); } catch { /* nothing to remove */ } await fallback.remove(key); },
    keys: async () => { try { return [...new Set([...(await persistent.keys()), ...(await fallback.keys())])]; } catch { return fallback.keys(); } },
  };
}
