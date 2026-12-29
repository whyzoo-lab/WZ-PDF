import {
  PDFHexString, PDFName, beginText, endText, popGraphicsState, pushGraphicsState,
  setFontAndSize, setTextMatrix, showText, type PDFFont, type PDFPage,
} from '@cantoo/pdf-lib'

/** Codes one simple font has room for; 0 is left out. */
const CODES = 255

const hex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, '0')

/** A character as ToUnicode writes it: UTF-16, a surrogate pair for the rest. */
const utf16 = (ch: string) => Array.from({ length: ch.length }, (_, i) => hex(ch.charCodeAt(i), 4)).join('')

/** Width in 1/1000 em: about what the document drew, which is all it is for. */
export function glyphlessWidth(ch: string): number {
  return /\p{M}|\p{Cf}/u.test(ch) ? 0 : 1000
}

/** The text cut where it changes between characters `font` has and ones it lacks. */
export function splitByFont(text: string, has: ReadonlySet<number>): { text: string; missing: boolean }[] {
  const parts: { text: string; missing: boolean }[] = []
  for (const ch of text) {
    const missing = !has.has(ch.codePointAt(0)!)
    const last = parts.at(-1)
    if (last && last.missing === missing) last.text += ch
    else parts.push({ text: ch, missing })
  }
  return parts
}

const charSets = new WeakMap<PDFFont, ReadonlySet<number>>()
export function charactersOf(font: PDFFont): ReadonlySet<number> {
  let set = charSets.get(font)
  if (!set) charSets.set(font, set = new Set(font.getCharacterSet()))
  return set
}

/** Writes `text` at a point, its baseline turned by `angle` degrees. */
export type DrawGlyphless = (text: string, x: number, y: number, size: number, angle: number) => void

/**
 * Fonts that draw nothing and only say which characters they stand for, for
 * symbols Noto Sans KR has no glyph for (❍, ∙, Hancom's private-use ones).
 *
 * Written with Noto they do not fail: they become its glyph 0, which has no
 * character, and come out of a copy or a search as U+0000. Type 3, since it
 * needs no font program: an empty glyph, a width and a ToUnicode map are a
 * complete font to every reader.
 */
export function addGlyphlessFont(page: PDFPage, characters: Iterable<string>): DrawGlyphless {
  const { context } = page.doc
  const chars = [...new Set(characters)]
  const codeOf = new Map<string, { font: PDFName; code: string }>()
  for (let from = 0; from < chars.length; from += CODES) {
    const part = chars.slice(from, from + CODES)
    const map: string[] = []
    // A bfchar block holds at most 100 entries.
    for (let i = 0; i < part.length; i += 100) {
      const block = part.slice(i, i + 100)
      map.push(`${block.length} beginbfchar`, ...block.map((ch, j) => `<${hex(i + j + 1, 2)}> <${utf16(ch)}>`), 'endbfchar')
    }
    const toUnicode = context.register(context.flateStream([
      '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
      '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
      '1 begincodespacerange', '<00> <FF>', 'endcodespacerange',
      ...map, 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
    ].join('\n')))
    const wide = context.register(context.stream('1000 0 d0'))
    const none = context.register(context.stream('0 0 d0'))
    const names = part.map((_, i) => `g${i + 1}`)
    const font = context.register(context.obj({
      Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      FirstChar: 1, LastChar: part.length, Widths: part.map(glyphlessWidth), Resources: {},
      Encoding: { Type: 'Encoding', Differences: [1, ...names.map(n => PDFName.of(n))] },
      CharProcs: Object.fromEntries(part.map((ch, i) => [names[i], glyphlessWidth(ch) ? wide : none])),
      ToUnicode: toUnicode,
    }))
    const key = page.node.newFontDictionary('Glyphless', font)
    part.forEach((ch, i) => codeOf.set(ch, { font: key, code: hex(i + 1, 2) }))
  }
  return (text, x, y, size, angle) => {
    const turn = (angle * Math.PI) / 180
    const ops = [
      pushGraphicsState(), beginText(),
      setTextMatrix(Math.cos(turn), Math.sin(turn), -Math.sin(turn), Math.cos(turn), x, y),
    ]
    for (const ch of text) {
      const { font, code } = codeOf.get(ch)!
      ops.push(setFontAndSize(font, size), showText(PDFHexString.of(code)))
    }
    page.pushOperators(...ops, endText(), popGraphicsState())
  }
}
