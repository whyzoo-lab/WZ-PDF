import type { TextLayerHighlight } from '../components/viewer/PdfTextLayer'

/** Characters [from, to) of one text item to mark; `to` may be Infinity. */
export interface HighlightPart { from: number; to: number; active: boolean }

/** Which characters of which item each match covers, matches in order. */
export function highlightParts(highlights: readonly TextLayerHighlight[] | undefined): Map<number, HighlightPart[]> {
  const parts = new Map<number, HighlightPart[]>()
  for (const h of highlights ?? []) {
    for (let i = h.itemStart; i <= h.itemEnd; i++) {
      const part = {
        from: i === h.itemStart ? h.startChar ?? 0 : 0,
        to: i === h.itemEnd ? h.endChar ?? Infinity : Infinity,
        active: h.active,
      }
      const list = parts.get(i)
      if (list) list.push(part)
      else parts.set(i, [part])
    }
  }
  return parts
}

/** Hangul, kana, ideographs and full-width forms: about twice a letter's width. */
const isWide = (c: string) => c.codePointAt(0)! >= 0x1100

/**
 * Where characters [from, to) (UTF-16 offsets) of `text` lie across its box, as
 * shares of its width. `charX` holds each character's left edge and the end of
 * the last (a HWP gives them); recognized text has none, so it is estimated.
 */
export function partBox(
  text: string, from: number, to: number,
  box: { width: number; height: number; charX?: number[] },
): { left: number; width: number } {
  const chars = [...text]
  const first = [...text.slice(0, from)].length
  const last = [...text.slice(0, to)].length
  let edges = box.charX
  if (edges?.length !== chars.length + 1 || edges[chars.length] > box.width * 1.1) {
    // Set downwards: a share of the width would mean nothing.
    if (chars.length > 1 && box.height > box.width) return { left: 0, width: 1 }
    edges = [0]
    for (const c of chars) edges.push(edges[edges.length - 1] + (isWide(c) ? 2 : 1))
  }
  const total = edges[chars.length]
  if (!total) return { left: 0, width: 1 }
  return { left: edges[first] / total, width: (edges[last] - edges[first]) / total }
}
