/**
 * The company logo as PNG data for jsPDF. The bytes are fetched first and drawn
 * from an object URL, so the canvas is never tainted and PNG, JPEG, WebP and SVG
 * all arrive as PNG. A logo that cannot be had is `null`, never an exception:
 * the invoice prints without it.
 */
export interface LogoImage {
  dataUrl: string;
  width: number;
  height: number;
}

/** Enough for a 45 mm box at about 300 dpi. */
const MAX_PIXELS = 600;

async function rasterise(blob: Blob): Promise<LogoImage> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('logo_not_an_image'));
      image.src = url;
    });
    const scale = Math.min(1, MAX_PIXELS / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    const context = canvas.getContext('2d');
    if (!context || canvas.width === 0 || canvas.height === 0) throw new Error('logo_not_drawn');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function loadLogo(
  url: string | null,
  draw: (blob: Blob) => Promise<LogoImage> = rasterise,
  fetcher: typeof fetch = fetch,
): Promise<LogoImage | null> {
  if (!url) return null;
  try {
    const response = await fetcher(url);
    if (!response.ok) return null;
    return await draw(await response.blob());
  } catch {
    return null;
  }
}
