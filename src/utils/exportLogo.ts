/**
 * The company's logo as the small PNG an export carries.
 *
 * Any failure (CORS, 404, an image the browser cannot decode, a file too large)
 * means a letterhead without a logo, never a failed export.
 */
import { STYLED_LIMITS } from '../lib/workbookContract';

const MAX_WIDTH = 600;
const MAX_HEIGHT = 240;
const FETCH_TIMEOUT_MS = 5_000;

export interface ExportLogoDeps {
  fetchImpl?: typeof fetch;
  /** Draws an image of any format into a PNG no larger than the box. */
  rasterise?: (image: Blob) => Promise<Blob>;
}

const cache = new Map<string, Promise<string | null>>();

export function fitWithin(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function rasteriseOnCanvas(image: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(image);
  const size = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('exportLogo: no 2d context');
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(png => (png ? resolve(png) : reject(new Error('exportLogo: no PNG'))), 'image/png'),
  );
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function read(url: string, deps: ExportLogoDeps): Promise<string | null> {
  try {
    const response = await (deps.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return null;
    const png = await (deps.rasterise ?? rasteriseOnCanvas)(await response.blob());
    if (png.size > STYLED_LIMITS.maxLogoBytes) return null;
    const encoded = await base64(png);
    return encoded.length > STYLED_LIMITS.maxLogoBase64Length ? null : encoded;
  } catch {
    return null;
  }
}

/** Base64 PNG, or null. A success is kept for the session; a failure is asked again. */
export function loadExportLogo(url: string, deps: ExportLogoDeps = {}): Promise<string | null> {
  const known = cache.get(url);
  if (known) return known;
  const loading = read(url, deps).then(png => {
    if (png === null) cache.delete(url);
    return png;
  });
  cache.set(url, loading);
  return loading;
}
