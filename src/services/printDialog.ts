/**
 * Opening the print dialog with what the reader chose in the app's preview.
 *
 * In the desktop app `window.print()` opens the bare Windows dialog with no
 * idea of the document: a portrait document came up set to landscape, and a
 * page range typed there failed. So the desktop app opens it through the main
 * process (`print-page` → `webContents.print`) with the orientation and pages
 * set; the web build keeps the browser's own dialog, which has its preview.
 */
export interface PrintChoice {
  /** Pages of what is laid out to print, 1-based. Omitted: all of them. */
  pages?: number[]
  landscape: boolean
}

/** 1-based pages → the 0-based inclusive runs `webContents.print` takes. */
export function pageRuns(pages: number[]): { from: number; to: number }[] {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  const runs: { from: number; to: number }[] = []
  for (const p of sorted) {
    const last = runs[runs.length - 1]
    if (last && last.to === p - 2) last.to = p - 1
    else runs.push({ from: p - 1, to: p - 1 })
  }
  return runs
}

/**
 * Most pages wider than tall → landscape. Sizes from the preview's pictures,
 * which are the pages as they will be printed.
 */
export function isLandscape(sizes: { width: number; height: number }[]): boolean {
  const wide = sizes.filter(s => s.width > s.height).length
  return wide * 2 > sizes.length
}

/** Resolves once the dialog is closed (printed or cancelled). */
export async function openPrintDialog(choice: PrintChoice): Promise<void> {
  const printPage = window.electronAPI?.printPage
  if (!printPage) { window.print(); return }
  const result = await printPage({
    landscape: choice.landscape,
    ...(choice.pages ? { pageRanges: pageRuns(choice.pages) } : {}),
  })
  if (!result.success && result.reason && result.reason !== 'cancelled') throw new Error(result.reason)
}

/**
 * `@page { size: portrait | landscape }` for the length of a print, so the
 * layout itself says which way the paper turns — the rasterised pages have no
 * page size of their own. Returns the remover.
 */
export function pageOrientationStyle(landscape: boolean): () => void {
  const style = document.createElement('style')
  style.textContent = `@page { size: ${landscape ? 'landscape' : 'portrait'}; }`
  document.head.appendChild(style)
  return () => style.remove()
}
