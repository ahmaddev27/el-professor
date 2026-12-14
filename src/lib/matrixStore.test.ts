import { describe, expect, it } from 'vitest';
import { createFakeIndexedDb } from '../test-utils/fakeIndexedDb';
import { createIndexedDbMatrixStore, createMemoryMatrixStore, defaultMatrixStore } from './matrixStore';

/** The matrix does not fit localStorage's 5 MB, so it lives here (14.12.2026): IndexedDB, else the page's memory. */
describe('the matrix store', () => {
  it('keeps a value past its own size limit, which localStorage would refuse', async () => {
    const store = createIndexedDbMatrixStore(createFakeIndexedDb());
    const big = 'x'.repeat(6 * 1024 * 1024);
    await store.set('simulatedRides.matrix.v2:a', big);
    expect((await store.get('simulatedRides.matrix.v2:a'))?.length).toBe(big.length);
  });

  it('answers null for a key it never held, lists its keys, and removes one', async () => {
    const store = createIndexedDbMatrixStore(createFakeIndexedDb());
    expect(await store.get('nope')).toBeNull();
    await store.set('b', '2');
    await store.set('a', '1');
    expect(await store.keys()).toEqual(['a', 'b']);
    await store.remove('a');
    expect(await store.keys()).toEqual(['b']);
  });

  it('a second store over the same database reads what the first wrote', async () => {
    const factory = createFakeIndexedDb();
    await createIndexedDbMatrixStore(factory).set('k', 'v');
    expect(await createIndexedDbMatrixStore(factory).get('k')).toBe('v');
  });

  it('the default store keeps the value in memory when the database refuses the write, never in localStorage', async () => {
    const store = defaultMatrixStore(createFakeIndexedDb({ failWrites: true }));
    await store.set('simulatedRides.matrix.v2:z', 'value');
    expect(await store.get('simulatedRides.matrix.v2:z')).toBe('value');
    expect(await store.keys()).toContain('simulatedRides.matrix.v2:z');
  });

  it('with no IndexedDB at all the default store is the page memory', async () => {
    const store = defaultMatrixStore(undefined);
    await store.set('m', '1');
    expect(await defaultMatrixStore(undefined).get('m')).toBe('1');
  });

  it('the memory store behaves like the persistent one', async () => {
    const store = createMemoryMatrixStore();
    await store.set('a', '1');
    expect(await store.get('a')).toBe('1');
    await store.remove('a');
    expect(await store.get('a')).toBeNull();
  });
});
