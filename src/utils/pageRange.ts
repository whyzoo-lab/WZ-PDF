/**
 * Pages to print, as typed in the print preview: "1-3, 5", "2~4", "7-" (to
 * the end). Returned in ascending order without repeats.
 *
 * The range is chosen here rather than in the OS print dialog: Electron opens
 * that dialog without a preview, so it does not know how many pages there are,
 * and a custom range typed there failed (reported on 1.29.13).
 */
export type PageRangeResult =
  | { pages: number[] }
  | { error: 'empty' | 'syntax' | 'outOfRange' }

export function parsePageRange(text: string, total: number): PageRangeResult {
  // "1 - 3" is one run: join the dash to its numbers before splitting on spaces.
  const parts = text.replace(/\s*([-~–—])\s*/g, '$1').split(/[,，、\s]+/).filter(Boolean)
  if (parts.length === 0) return { error: 'empty' }
  const pages = new Set<number>()
  for (const part of parts) {
    const m = /^(\d+)(?:[-~–—](\d*))?$/.exec(part)
    if (!m) return { error: 'syntax' }
    const from = Number(m[1])
    // "7-" runs to the last page; a lone number is that page.
    const to = m[2] === undefined ? from : m[2] === '' ? total : Number(m[2])
    if (from < 1 || to < from) return { error: 'syntax' }
    if (to > total) return { error: 'outOfRange' }
    for (let p = from; p <= to; p++) pages.add(p)
  }
  return { pages: [...pages].sort((a, b) => a - b) }
}
