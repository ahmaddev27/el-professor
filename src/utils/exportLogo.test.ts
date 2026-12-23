/** A logo that cannot be had is no logo, never a failed export. */
import { describe, expect, it, vi } from 'vitest';
import { STYLED_LIMITS } from '../lib/workbookContract';
import { fitWithin, loadExportLogo } from './exportLogo';

const answering = (status = 200) =>
  vi.fn(async () => new Response('img', { status })) as unknown as typeof fetch;
const png = (text: string) => async () => new Blob([text]);

describe('loadExportLogo', () => {
  it('answers the PNG as base64 and asks once per address', async () => {
    const fetchImpl = answering();
    const deps = { fetchImpl, rasterise: png('PNG') };
    expect(await loadExportLogo('https://x.example/a.png', deps)).toBe(btoa('PNG'));
    expect(await loadExportLogo('https://x.example/a.png', deps)).toBe(btoa('PNG'));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('is null for a missing file, and asks again next time', async () => {
    const fetchImpl = answering(404);
    expect(await loadExportLogo('https://x.example/b.png', { fetchImpl, rasterise: png('PNG') })).toBeNull();
    expect(await loadExportLogo('https://x.example/b.png', { fetchImpl, rasterise: png('PNG') })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('is null when the image cannot be drawn', async () => {
    const rasterise = async () => { throw new Error('tainted'); };
    expect(await loadExportLogo('https://x.example/c.png', { fetchImpl: answering(), rasterise })).toBeNull();
  });

  it('is null for a file the service would refuse as too large', async () => {
    const rasterise = png('x'.repeat(STYLED_LIMITS.maxLogoBytes + 1));
    expect(await loadExportLogo('https://x.example/d.png', { fetchImpl: answering(), rasterise })).toBeNull();
  });
});

describe('fitWithin', () => {
  it('scales into 600 by 240 and never enlarges', () => {
    expect(fitWithin(1200, 240)).toEqual({ width: 600, height: 120 });
    expect(fitWithin(100, 480)).toEqual({ width: 50, height: 240 });
    expect(fitWithin(80, 40)).toEqual({ width: 80, height: 40 });
  });
});
