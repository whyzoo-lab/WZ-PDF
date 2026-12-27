/**
 * Image Export (ZIP)
 *
 * Renders every PDF page to a PNG at high resolution (scale 2×) using pdfjs,
 * then packages all pages into a single ZIP file via JSZip.
 *
 * Each page is drawn as it prints: with its stamps, signatures and comments,
 * and the form as filled in. (They were left out until 1.29.23, so a stamped
 * page came out of the ZIP without its stamp.)
 */

import JSZip from 'jszip'
import type { ViewerDoc } from '../types/viewerDoc'
import type { Annotation } from '../types/annotation'
import { stripDocExt } from '../utils/download'

/** Render scale for exported images — 2× gives ~144 DPI equivalent. */
const EXPORT_SCALE = 2

/** Convert a canvas element to a PNG Blob. */
function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('canvas.toBlob returned null'))),
      'image/png',
    )
  })
}

/**
 * Export all pages of a PDF as PNG images bundled in a ZIP file.
 *
 * @param pdfDoc      ViewerDoc
 * @param numPages    Total page count
 * @param filename    Source filename — used to derive file/folder names
 * @param annotations The marks on the pages
 * @param onProgress  Called after each page is rendered: (current, total)
 */
export async function buildImagesExport(
  pdfDoc: ViewerDoc,
  numPages: number,
  filename: string,
  annotations: Annotation[],
  onProgress?: (current: number, total: number) => void,
): Promise<{ blob: Blob; filename: string }> {
  const baseName  = stripDocExt(filename)
  const padWidth  = String(numPages).length   // e.g. 3 for 100+ pages
  const zip       = new JSZip()
  const [{ commentRenderParams }, { applyFormStorage }, { drawAnnotations }] = await Promise.all([
    import('./pdfCommentImport'), import('./pdfForms'), import('./annotationCanvas'),
  ])

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    onProgress?.(pageNum, numPages)

    const page     = await pdfDoc.getPage(pageNum)
    const viewport = page.getViewport({ scale: EXPORT_SCALE })

    const canvas    = document.createElement('canvas')
    canvas.width    = Math.round(viewport.width)
    canvas.height   = Math.round(viewport.height)

    // As usePrint draws a page: comments by us, form fields by pdf.js from the
    // values filled in, which only the print intent does.
    const extra = await commentRenderParams(pdfDoc, pageNum)
    await applyFormStorage(pdfDoc, pageNum, annotations)
    await page.render({ canvas, viewport, intent: 'print', ...extra } as Parameters<typeof page.render>[0]).promise
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('2d context unavailable')
    // Below EXPORT_SCALE where a very large picture capped its raster.
    await drawAnnotations(ctx, annotations, pageNum, EXPORT_SCALE * (canvas.width / Math.round(viewport.width)), { comments: true })

    const blob      = await canvasToPngBlob(canvas)
    const padded    = String(pageNum).padStart(padWidth, '0')
    zip.file(`${baseName}_page_${padded}.png`, blob)
  }

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })

  return { blob: zipBlob, filename: `${baseName}_images.zip` }
}
