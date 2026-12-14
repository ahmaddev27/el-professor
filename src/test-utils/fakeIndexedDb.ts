/**
 * A just-enough IndexedDB for the matrix store's tests: one database, object stores keyed by an
 * explicit key, requests that answer on a later tick the way a browser's do. Not a general fake:
 * only `open`, `createObjectStore`, `transaction`, `get`, `put`, `delete` and `getAllKeys`.
 */
type Stores = Map<string, Map<string, unknown>>;

function answer<T>(result: T, fail?: Error): IDBRequest<T> {
  const req = { result, error: fail ?? null, onsuccess: null, onerror: null } as unknown as IDBRequest<T> & { onsuccess: (() => void) | null; onerror: (() => void) | null };
  setTimeout(() => (fail ? req.onerror?.() : req.onsuccess?.()), 0);
  return req;
}

export function createFakeIndexedDb(options: { failWrites?: boolean } = {}): IDBFactory {
  const databases = new Map<string, Stores>();
  const factory = {
    open(name: string) {
      const fresh = !databases.has(name);
      const stores: Stores = databases.get(name) ?? new Map();
      databases.set(name, stores);
      const db = {
        createObjectStore: (store: string) => { stores.set(store, new Map()); },
        transaction: (store: string) => ({
          objectStore: () => {
            const data = stores.get(store)!;
            return {
              get: (key: string) => answer(data.get(key)),
              put: (value: unknown, key: string) => options.failWrites ? answer(undefined, new Error('quota')) : (data.set(key, value), answer(key)),
              delete: (key: string) => (data.delete(key), answer(undefined)),
              getAllKeys: () => answer([...data.keys()].sort()),
            };
          },
        }),
      };
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null } as unknown as { [handler: string]: unknown; onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null } & IDBOpenDBRequest;
      setTimeout(() => { if (fresh) req.onupgradeneeded?.(); req.onsuccess?.(); }, 0);
      return req;
    },
  };
  return factory as unknown as IDBFactory;
}
