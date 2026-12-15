/**
 * How a page is drawn for the printer.
 *
 * Pages (PDF, HWP, pictures) reach the printer as one picture each. Until
 * 1.29.19 that picture was 180 dpi (2.5 px a point) and a JPEG: an office
 * printer at 600 dpi stretched it 3.3x, so glyph edges blurred, thin strokes
 * and grey text faded, and JPEG left smudges round the letters. Now: 300 dpi,
 * lossless PNG.
 */

export const PRINT_DPI = 300

/**
 * At most this many pixels a page (~A2 at 300 dpi), and no side over the
 * canvas limit — a bigger page is drawn at fewer dots, not refused. An A4
 * page is 8.7 M.
 */
export const MAX_PRINT_PIXELS = 36 * 1024 * 1024
const MAX_SIDE = 16384

/** Pixels per point for a page of this size in points. */
export function printScale(widthPt: number, heightPt: number): number {
  let k = PRINT_DPI / 72
  k = Math.min(k, MAX_SIDE / widthPt, MAX_SIDE / heightPt)
  if (widthPt * heightPt * k * k > MAX_PRINT_PIXELS) k = Math.sqrt(MAX_PRINT_PIXELS / (widthPt * heightPt))
  return k
}

/**
 * A text page as PNG is 1-2 MB at 300 dpi; a scanned or photo page can be
 * 20 MB, and a long scan held as such would be gigabytes while printing.
 * Past this, a JPEG is taken instead when it is smaller — a photo loses
 * nothing visible to it, and the text in a scan is already a picture.
 */
export const PNG_LIMIT_BYTES = 8 * 1024 * 1024
const JPEG_QUALITY = 0.92

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('page image could not be encoded'))), type, quality))
}

export async function encodeForPrint(canvas: HTMLCanvasElement): Promise<Blob> {
  const png = await toBlob(canvas, 'image/png')
  if (png.size <= PNG_LIMIT_BYTES) return png
  const jpeg = await toBlob(canvas, 'image/jpeg', JPEG_QUALITY)
  return jpeg.size < png.size ? jpeg : png
}
