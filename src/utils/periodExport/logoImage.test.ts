import { describe, expect, it } from 'vitest';
import { loadLogo } from './logoImage';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('the logo', () => {
  const answer = (ok: boolean) => (async () => ({ ok, blob: async () => new Blob() })) as unknown as typeof fetch;
  const drawn = { dataUrl: PIXEL, width: 1, height: 1 };

  it('is drawn when it can be fetched', async () => {
    expect(await loadLogo('https://example.com/logo.png', async () => drawn, answer(true))).toEqual(drawn);
  });

  it('is nothing, never an exception, when it cannot', async () => {
    const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await loadLogo(null, async () => drawn, answer(true))).toBeNull();
    expect(await loadLogo('x', async () => drawn, answer(false))).toBeNull();
    expect(await loadLogo('x', async () => drawn, failing)).toBeNull();
    expect(await loadLogo('x', async () => { throw new Error('not an image'); }, answer(true))).toBeNull();
  });
});
