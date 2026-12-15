// src/services/sheetDoc.ts
//
// Spreadsheets (.xlsx/.xlsm, legacy .xls, .ods, .csv/.tsv/.psv) → an HTML table, via hucre.
//
// hucre reads values, styles and merges; this module draws them the way Excel
// does closely enough to read a sheet: column widths and row heights, fonts,
// fills, borders, number formats, merged cells, text running over empty
// neighbours, column letters and row numbers.
//
// The table is generated here as a string (escaped by us, never from markup in
// the file), because a real sheet is tens of thousands of cells and DOM built
// through React for each would be the slow part of opening it. Every value the
// file controls that lands in a style attribute — colours, font names, sizes —
// is validated first, so a crafted file cannot write its own CSS.

import { readXlsx, readXls, resolveThemeColor } from 'hucre/xlsx'
import { readOds } from 'hucre/ods'
import { parseCsv } from 'hucre/csv'
import { formatValue, EncryptedFileError } from 'hucre'
import type {
  BorderSide, Cell, CellImage, CellStyle, CellValue, Color, FontStyle, Sheet, Workbook,
} from 'hucre'
import { escapeHtml, toBase64 } from '../utils/text'
import { decodeTextOffThread } from './textDecode'
import {
  CELL_TEXT_INSET, colWidthPx, defaultColPx, FIT_MAX_DIGITS, fitColumnWidths, fitNumber, maxDigitWidth,
  scientific, textMeasure,
  type FontSpec, type Measure,
} from './sheetFit'
import { ROW_HEADER_PX } from './sheetWindow'

export type SheetFormat = 'xlsx' | 'xls' | 'ods' | 'csv'

export interface LoadedWorkbook {
  workbook: Workbook
  format: SheetFormat
}

import { EncryptedWorkbookError } from './sheetErrors'
export { EncryptedWorkbookError }

const OLE2 = [0xD0, 0xCF, 0x11, 0xE0]
const ZIP = [0x50, 0x4B, 0x03, 0x04]
const startsWith = (b: Uint8Array, sig: number[]) => sig.every((v, i) => b[i] === v)

/**
 * Read a workbook whole — every row. A 58 MB, 215,897 x 38 export takes ~9 s
 * (measured in Node; most of it inflating a 277 MB sheet part) and settles at
 * ~134 MB of heap. hucre drops per-cell styles on a sheet that large, so such a
 * sheet shows its values unstyled; nothing is left out.
 */
export async function loadWorkbook(bytes: ArrayBuffer, name: string): Promise<LoadedWorkbook> {
  const head = new Uint8Array(bytes.slice(0, 512))
  try {
    if (startsWith(head, OLE2)) {
      // An encrypted .xlsx is also an OLE2 container (EncryptionInfo +
      // EncryptedPackage), which readXls rejects; readXlsx recognises it.
      if (name.toLowerCase().endsWith('.xls')) {
        return { workbook: await readXls(new Uint8Array(bytes)), format: 'xls' }
      }
      return { workbook: await readXlsx(new Uint8Array(bytes), { readStyles: true }), format: 'xlsx' }
    }
    if (startsWith(head, ZIP)) {
      const ascii = new TextDecoder('latin1').decode(head)
      if (ascii.includes('application/vnd.oasis.opendocument.spreadsheet')) {
        return { workbook: await readOds(new Uint8Array(bytes), { readStyles: true }), format: 'ods' }
      }
      return { workbook: await readXlsx(new Uint8Array(bytes), { readStyles: true }), format: 'xlsx' }
    }
  } catch (err) {
    if (err instanceof EncryptedFileError) throw new EncryptedWorkbookError()
    throw err
  }
  // CSV: shown as written. Type inference would turn "007" into 7 and "1.50"
  // into 1.5 — a viewer should not reformat what is in the file.
  // TSV (tabs) and PSV (pipes) are the same reader with another delimiter.
  // Named, not left to detection: a tab- or pipe-separated file whose text
  // holds commas could be taken for a CSV.
  const delimiter = /\.tsv$/i.test(name) ? '\t' : /\.psv$/i.test(name) ? '|' : undefined
  const rows = parseCsv(await decodeTextOffThread(bytes), { typeInference: false, delimiter })
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0)
  for (const r of rows) while (r.length < width) r.push(null)
  const sheetName = name.replace(/\.[^.]+$/, '') || 'Sheet1'
  return { workbook: { sheets: [{ name: sheetName, rows }] }, format: 'csv' }
}

// ── Rendering ──────────────────────────────────────────────────────────────

/**
 * A sheet laid out for drawing: everything that is the same whichever rows are
 * on screen, plus `rows(from, to)` to draw any run of them. A 215,897-row
 * export cannot be one DOM table, and cutting it short is no answer in a
 * viewer meant for people without Excel — so the view draws the rows in sight
 * and stands spacers in for the rest (see SheetView).
 */
export interface SheetLayout {
  /** Nothing in the sheet at all (or a chart sheet). */
  empty: boolean
  /** Rows that are drawn (hidden rows are not). */
  rowCount: number
  /** Sheet row number (0-based) of each drawn row. */
  rowNumbers: number[]
  /** rowTop[i] = declared top of drawn row i below the header, px; length rowCount + 1. */
  rowTop: Float64Array
  /** Columns drawn, plus the row-number column (not when laid out for print). */
  columnCount: number
  /** Width of the whole table, px. */
  tableWidth: number
  /** colLeft[i] = declared left of drawn column i, px past the row numbers; length columns + 1. */
  colLeft: Float64Array
  /** `<table …><colgroup>…</colgroup><thead>…</thead>` — close with `</table>`. */
  tableOpen: string
  /**
   * The same, for drawing only columns [cFrom, cTo): a spacer column stands in
   * for the columns either side, so the table keeps its width.
   */
  head(cFrom?: number, cTo?: number): string
  /**
   * Drawn rows [from, to) as `<tr>` markup — of columns [cFrom, cTo) only,
   * with a spacer cell either side, to go under `head(cFrom, cTo)`.
   */
  rows(from: number, to: number, cFrom?: number, cTo?: number): string
  /**
   * The text shown in drawn row `ri`, drawn column `ci` — what find matches
   * against when the sheet is too large to be in the DOM at once. A cell a
   * merge covers reads as empty, so a merged value is found once.
   */
  textAt(ri: number, ci: number): string
}

export interface RenderedSheet {
  html: string
  empty: boolean
}

/** Index of the first element of a sorted array that is >= value. */
function lowerBound(sorted: ArrayLike<number>, value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** How many of a sorted array's values fall in [from, to]. */
const countIn = (sorted: number[], from: number, to: number) =>
  lowerBound(sorted, to + 1) - lowerBound(sorted, from)

// Excel's default palette for `indexed` colours (BIFF8, 0–63). 64 and 65 are
// "system foreground / background".
const INDEXED = (
  '000000FFFFFFFF000000FF000000FFFFFF00FF00FF00FFFF000000FFFFFFFF000000FF000000FFFFFF00FF00FF00FFFF' +
  '800000008000000080808000800080008080C0C0C0808080' +
  '9999FF993366FFFFCCCCFFFF660066FF8080' + '0066CCCCCCFF000080FF00FFFFFF0000FFFF800080800000008080' + '0000FF' +
  '00CCFFCCFFFFCCFFCCFFFF9999CCFFFF99CCCC99FFFFCC99' + '3366FF33CCCC99CC00FFCC00FF9900FF6600666699969696' +
  '003366339966003300333300993300993366333399333333'
).match(/.{6}/g) as string[]

const HEX6 = /^[0-9A-Fa-f]{6}$/

/**
 * A cell's `theme` number as a slot of the theme's colour list. The list is in
 * the order theme1.xml writes it — dk1, lt1, dk2, lt2, accents — but Excel
 * numbers the first four as lt1, dk1, lt2, dk2: "Text 1" is `theme="1"` and
 * means dk1. hucre indexes the list as written, so black body text came out
 * white on a white sheet, and "Background 1" fills black.
 */
export const themeSlot = (index: number) => (index >= 0 && index < 4 ? index ^ 1 : index)

function cssColor(color: Color | undefined, theme: string[] | undefined): string | null {
  if (!color) return null
  let hex: string | null = null
  if (color.rgb) {
    const rgb = color.rgb.length === 8 ? color.rgb.slice(2) : color.rgb   // ARGB → RGB
    if (HEX6.test(rgb)) hex = rgb
  } else if (color.theme !== undefined && theme?.length) {
    try {
      const resolved = resolveThemeColor(theme, themeSlot(color.theme), color.tint).replace(/^#/, '')
      if (HEX6.test(resolved)) hex = resolved
    } catch { /* unknown theme slot */ }
  } else if (color.indexed !== undefined) {
    if (color.indexed === 64) hex = '000000'
    else if (color.indexed === 65) hex = 'FFFFFF'
    else hex = INDEXED[color.indexed] ?? null
  }
  return hex ? `#${hex.toLowerCase()}` : null
}

/** A font name safe to put inside a quoted CSS string. */
function fontName(name: string | undefined): string | null {
  if (!name) return null
  const safe = name.replace(/[^\p{L}\p{N} _-]/gu, '').trim()
  return safe || null
}

function fontCss(font: FontStyle | undefined, theme: string[] | undefined): string {
  if (!font) return ''
  const out: string[] = []
  const family = fontName(font.name)
  if (family) out.push(`font-family:"${family}",var(--wz-sheet-font)`)
  if (typeof font.size === 'number' && font.size > 0 && font.size < 410) out.push(`font-size:${font.size}pt`)
  if (font.bold) out.push('font-weight:700')
  if (font.italic) out.push('font-style:italic')
  const lines = [font.underline ? 'underline' : '', font.strikethrough ? 'line-through' : ''].filter(Boolean)
  if (lines.length) out.push(`text-decoration:${lines.join(' ')}`)
  const color = cssColor(font.color, theme)
  if (color) out.push(`color:${color}`)
  if (font.vertAlign === 'superscript') out.push('vertical-align:super;font-size:smaller')
  if (font.vertAlign === 'subscript') out.push('vertical-align:sub;font-size:smaller')
  return out.join(';')
}

function fillColor(style: CellStyle | undefined, theme: string[] | undefined): string | null {
  const fill = style?.fill
  if (!fill) return null
  if (fill.type === 'pattern') {
    if (!fill.pattern || fill.pattern === 'none') return null
    // A patterned fill is drawn as its foreground: close enough to read by.
    return cssColor(fill.fgColor, theme) ?? cssColor(fill.bgColor, theme)
  }
  return cssColor(fill.stops[0]?.color, theme)
}

const BORDER_WEIGHT: Record<string, number> = {
  hair: 1, thin: 2, dotted: 2, dashed: 2, dashDot: 2, dashDotDot: 2,
  mediumDashed: 3, mediumDashDot: 3, mediumDashDotDot: 3, slantDashDot: 3,
  medium: 4, double: 5, thick: 6,
}

function borderCss(side: BorderSide, theme: string[] | undefined): string {
  const color = cssColor(side.color, theme) ?? '#000'
  switch (side.style) {
    case 'thick': return `3px solid ${color}`
    case 'double': return `3px double ${color}`
    case 'medium': return `2px solid ${color}`
    case 'mediumDashed': case 'mediumDashDot': case 'mediumDashDotDot': case 'slantDashDot':
      return `2px dashed ${color}`
    case 'dotted': return `1px dotted ${color}`
    case 'dashed': case 'dashDot': case 'dashDotDot': return `1px dashed ${color}`
    default: return `1px solid ${color}`
  }
}

/** "A", "B", … "Z", "AA" … */
export function columnLetter(index: number): string {
  let n = index + 1
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/**
 * Excel's "General": up to ~11 significant digits, scientific beyond that.
 * JavaScript's own `String(1/3)` prints 16 digits, which Excel never shows.
 */
export function formatGeneral(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (value === 0) return '0'
  const abs = Math.abs(value)
  if (abs >= 1e11 || abs < 1e-9) {
    return scientific(value, 5)
  }
  return String(Number(value.toPrecision(10)))
}

function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
  const time = d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds()
    ? ` ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` : ''
  return date + time
}

/** What Excel would print in the cell. */
export function displayValue(value: CellValue | undefined, cell: Cell | undefined, is1904 = false): string {
  let v = value ?? null
  if (v === null && cell?.type === 'formula') v = cell.formulaResult ?? null
  if (v === null) return ''
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  const numFmt = cell?.style?.numFmt
  const custom = numFmt && numFmt.toLowerCase() !== 'general' ? numFmt : null
  if (v instanceof Date) {
    if (custom) try { return formatValue(v, custom, { is1904 }) } catch { /* fall through */ }
    return isoDate(v)
  }
  if (typeof v === 'number') {
    if (custom) try { return formatValue(v, custom, { is1904 }) } catch { /* fall through */ }
    return formatGeneral(v)
  }
  return String(v)
}

const NUMERIC_TEXT = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?%?$/

/** Row height in points → pixels. */
const rowPx = (points: number) => Math.max(0, Math.round(points * 96 / 72))

interface Edge { css: string; weight: number }

/** Picture formats drawn from a sheet. SVG is left out: nothing needs it. */
const PICTURE_TYPES: Record<string, string> = {
  png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
}

/**
 * The picture id in a WPS Office `=DISPIMG("<id>",1)` formula. The id is
 * bounded so a hostile formula cannot make this scan long.
 */
function dispimgId(formula: string | undefined): string | undefined {
  if (!formula || formula.length > 1000) return undefined
  return /DISPIMG\(\s*"([^"]{1,200})"/i.exec(formula)?.[1]
}

/** Pixels from one row/column to another, counting only the visible ones. */
function spanPx(visible: number[], from: number, to: number, size: (i: number) => number): number {
  return visible.filter(i => i >= from && i < to).reduce((sum, i) => sum + size(i), 0)
}

/** Draw a whole sheet as one table — for small sheets, print and tests. */
export interface LayoutOptions {
  /**
   * Delimited text (CSV, TSV, PSV): right-align numeric-looking text, since the file
   * holds no types, and size each column to its content, since it holds no
   * widths either.
   */
  csv?: boolean
  /**
   * Lay out for paper, as Excel saves a PDF: no column letters or row
   * numbers, and no gridlines — only the borders the sheet itself draws.
   */
  print?: boolean
  /** Text width in px; measured on a canvas in the page, estimated elsewhere. */
  measure?: Measure
}

export function renderSheetHtml(sheet: Sheet, workbook: Workbook, opts: LayoutOptions = {}): RenderedSheet {
  const layout = layoutSheet(sheet, workbook, opts)
  if (layout.empty) return { html: '', empty: true }
  return { html: `${layout.tableOpen}<tbody>${layout.rows(0, layout.rowCount)}</tbody></table>`, empty: false }
}

/**
 * Lay one sheet out as a table.
 *
 * Borders follow Excel's model, not CSS's: each edge between two cells is
 * decided once — the heavier of what either cell says, else a gridline — and
 * drawn by one of them (the cell to its left or above), in a non-collapsing
 * table. CSS's own collapsing rules would settle a tie between an explicit
 * border and a gridline by position, dropping a thin border on the left side
 * of a cell; and in the separate model two cells that both carry the shared
 * border would draw it twice.
 */
export function layoutSheet(sheet: Sheet, workbook: Workbook, opts: LayoutOptions = {}): SheetLayout {
  const theme = workbook.themeColors
  const is1904 = workbook.dateSystem === '1904'
  const rows = sheet.rows ?? []
  const cells = sheet.cells ?? new Map<string, Cell>()
  // No key string when there is nothing to find: a CSV has no cell styles, and
  // building "r,c" for each of its 31.6 M cells was 10 s of find's index
  // (profiled in the app) — and as much garbage for the GC.
  const cellAt = (r: number, c: number) => (cells.size === 0 ? undefined : cells.get(`${r},${c}`))

  // ── Pictures placed in a cell ──
  // Excel's "Place in Cell" leaves #VALUE! in the cell and the picture in its
  // rich data parts; hucre reads it as an empty cell naming the picture
  // (`cellImage`). WPS Office writes =DISPIMG("<id>",1) instead, its picture
  // listed under that id. Both pictures are in `workbook.cellImages`.
  const cellImages = new Map((workbook.cellImages ?? []).map(img => [img.id, img]))
  const pictureOf = (cell: Cell | undefined): CellImage | undefined => {
    if (!cell || cellImages.size === 0) return undefined
    const id = cell.cellImage ?? dispimgId(cell.formula)
    const img = id === undefined ? undefined : cellImages.get(id)
    return img && PICTURE_TYPES[img.type] ? img : undefined
  }
  const pictureSrc = new Map<string, string>()   // id → data URL, encoded once
  const srcOf = (img: CellImage) => {
    let src = pictureSrc.get(img.id)
    if (src === undefined) {
      src = `data:${PICTURE_TYPES[img.type]};base64,${toBase64(img.data)}`
      pictureSrc.set(img.id, src)
    }
    return src
  }

  // ── Extent: the last row and column with anything worth showing ──
  let lastRow = -1
  let lastCol = -1
  rows.forEach((row, r) => row.forEach((v, c) => {
    if (v !== null && v !== '') { if (r > lastRow) lastRow = r; if (c > lastCol) lastCol = c }
  }))
  for (const [key, cell] of cells) {
    const visible = cell.style?.fill || cell.style?.border || cell.richText?.length
      || (cell.type === 'formula' && cell.formulaResult != null) || pictureOf(cell)
    if (!visible) continue
    const [r, c] = key.split(',').map(Number)
    if (r > lastRow) lastRow = r
    if (c > lastCol) lastCol = c
  }
  // Pictures count too: a logo or a seal can sit beyond the last value.
  for (const img of sheet.images ?? []) {
    lastRow = Math.max(lastRow, img.anchor.from.row)
    lastCol = Math.max(lastCol, img.anchor.from.col)
  }
  for (const m of sheet.merges ?? []) {
    if (m.startRow <= lastRow && m.startCol <= lastCol) {
      lastRow = Math.max(lastRow, m.endRow)
      lastCol = Math.max(lastCol, m.endCol)
    }
  }
  if (lastRow < 0 || lastCol < 0 || sheet.kind && sheet.kind !== 'worksheet') {
    return {
      empty: true, rowCount: 0, rowNumbers: [], rowTop: new Float64Array(1), columnCount: 0, tableWidth: 0,
      colLeft: new Float64Array(1), tableOpen: '', head: () => '', rows: () => '', textAt: () => '',
    }
  }

  const columns = sheet.columns ?? []
  const visibleCols: number[] = []
  for (let c = 0; c <= lastCol; c++) if (!columns[c]?.hidden) visibleCols.push(c)
  const endRow = lastRow
  const visibleRows: number[] = []
  for (let r = 0; r <= endRow; r++) if (!sheet.rowDefs?.get(r)?.hidden) visibleRows.push(r)

  const colPos = new Map(visibleCols.map((c, i) => [c, i]))

  // ── Column widths, in the default font's digit widths as Excel counts them ──
  const measure = opts.measure ?? textMeasure()
  const defaultFont = fontName(workbook.defaultFont?.name)
  const defaultSize = workbook.defaultFont?.size ? Math.min(72, Math.max(6, workbook.defaultFont.size)) : undefined
  const baseFont: FontSpec = { family: defaultFont, sizePt: defaultSize }
  const mdw = maxDigitWidth(baseFont, measure)
  const defaultPx = sheet.defaultColWidth ? colWidthPx(sheet.defaultColWidth, mdw) : defaultColPx(mdw)
  // A CSV, TSV or PSV says nothing about widths, and every column at Excel's
  // default cut dates, codes and names short: each is sized to its content.
  const fitted = opts.csv
    ? fitColumnWidths(rows, visibleCols, baseFont, measure, defaultPx, mdw * FIT_MAX_DIGITS)
    : null
  const colWidth = (c: number) => {
    if (fitted) return fitted[colPos.get(c) ?? -1] ?? defaultPx
    const w = columns[c]?.width
    return w !== undefined && w >= 0 ? colWidthPx(w, mdw) : defaultPx
  }
  const fontOf = (font: FontStyle | undefined): FontSpec => !font ? baseFont : {
    family: fontName(font.name) ?? defaultFont,
    sizePt: typeof font.size === 'number' && font.size > 0 && font.size < 410 ? font.size : defaultSize,
    bold: !!font.bold,
    italic: !!font.italic,
  }
  const rowIndex = (r: number) => {
    const i = lowerBound(visibleRows, r)
    return visibleRows[i] === r ? i : -1
  }

  // ── Merges → spans over visible rows/columns, and the cells they cover ──
  // A span's row count is worked out when it is drawn, because a run of rows
  // may start or stop part-way through it.
  const spans = new Map<string, { cs: number; endRow: number; endCol: number }>()
  const covered = new Map<string, string>()   // covered cell → its span's anchor
  for (const m of sheet.merges ?? []) {
    if (m.startRow > endRow) continue
    const mEndRow = Math.min(m.endRow, endRow)
    const rs = countIn(visibleRows, m.startRow, mEndRow)
    const cs = visibleCols.filter(c => c >= m.startCol && c <= m.endCol).length
    if (rs === 0 || cs === 0) continue
    // The span is anchored at the first *visible* cell of the range.
    const r0 = visibleRows[lowerBound(visibleRows, m.startRow)]
    const c0 = visibleCols.find(c => c >= m.startCol)!
    const anchor = `${r0},${c0}`
    for (let r = m.startRow; r <= mEndRow; r++) {
      for (let c = m.startCol; c <= m.endCol; c++) covered.set(`${r},${c}`, anchor)
    }
    covered.delete(anchor)
    spans.set(anchor, { cs, endRow: mEndRow, endCol: m.endCol })
  }

  // On screen, the sheet's view setting; on paper, its print setting, which
  // Excel leaves off unless asked.
  const showGrid = opts.print ? sheet.pageSetup?.showGridLines === true : sheet.view?.showGridLines !== false
  const headings = !opts.print
  const defaultHeight = sheet.defaultRowHeight ?? 15
  const valueAt = (r: number, c: number) => rows[r]?.[c] ?? null
  const hasValue = (r: number, c: number) => {
    const v = valueAt(r, c)
    return (v !== null && v !== '') || covered.has(`${r},${c}`) || spans.has(`${r},${c}`)
  }
  const fillAt = (r: number, c: number) => fillColor(cellAt(r, c)?.style, theme)
  const side = (r: number, c: number, which: 'top' | 'right' | 'bottom' | 'left'): Edge | null => {
    const s = cellAt(r, c)?.style?.border?.[which]
    if (!s || !s.style) return null
    return { css: borderCss(s, theme), weight: BORDER_WEIGHT[s.style] ?? 2 }
  }
  const heavier = (a: Edge | null, b: Edge | null) => (!a ? b : !b ? a : b.weight > a.weight ? b : a)
  const grid = (filled: boolean) => (showGrid && !filled ? '1px solid var(--wz-sheet-grid)' : '1px solid transparent')

  const nextCol = (c: number) => visibleCols[(colPos.get(c) ?? -2) + 1]
  const nextRow = (r: number) => {
    const i = rowIndex(r)
    return i === -1 ? undefined : visibleRows[i + 1]
  }

  // ── Pictures (a logo, the company seal on a quote) ──
  // Each is placed in the cell it is anchored to, as an absolutely positioned
  // child of that cell, so it lands where the rows really are once laid out —
  // a wrapped row is taller than its declared height.
  const pictures = new Map<string, string[]>()
  for (const img of sheet.images ?? []) {
    const mime = PICTURE_TYPES[img.type]
    if (!mime) continue
    let r = visibleRows.find(x => x >= img.anchor.from.row)
    let c = visibleCols.find(x => x >= img.anchor.from.col)
    if (r === undefined || c === undefined) continue
    if (covered.has(`${r},${c}`)) {
      // Anchored inside a merge: the merge's own cell is the one drawn.
      const owner = [...spans.entries()].find(([k, sp]) => {
        const [r0, c0] = k.split(',').map(Number)
        return r! >= r0 && r! <= sp.endRow && c! >= c0 && c! <= sp.endCol
      })
      if (!owner) continue
      ;[r, c] = owner[0].split(',').map(Number)
    }
    const to = img.anchor.to
    const width = img.width ?? (to ? spanPx(visibleCols, img.anchor.from.col, to.col, colWidth) : 0)
    const height = img.height ?? (to ? spanPx(visibleRows, img.anchor.from.row, to.row, x => rowPx(sheet.rowDefs?.get(x)?.height ?? defaultHeight)) : 0)
    if (!(width > 0 && height > 0)) continue
    const tag = `<img class="wz-sheet-img" alt="${escapeHtml(img.altText ?? '')}" src="data:${mime};base64,${toBase64(img.data)}" style="width:${Math.round(width)}px;height:${Math.round(height)}px">`
    const key = `${r},${c}`
    pictures.set(key, [...(pictures.get(key) ?? []), tag])
  }

  // ── The parts that do not depend on which rows are drawn ──
  const widths = visibleCols.map(colWidth)
  const colCount = visibleCols.length
  const colLeft = new Float64Array(colCount + 1)
  for (let i = 0; i < colCount; i++) colLeft[i + 1] = colLeft[i] + widths[i]
  const tableStyle = [
    // An explicit width, so the fixed layout uses the column widths and
    // nothing else: with an intrinsic width, text running over its neighbours
    // widened its own column to fit.
    `width:${(headings ? ROW_HEADER_PX : 0) + colLeft[colCount]}px`,
    defaultFont ? `font-family:"${defaultFont}",var(--wz-sheet-font)` : '',
    defaultSize ? `font-size:${defaultSize}pt` : '',
  ].filter(Boolean).join(';')
  const head = (cFrom = 0, cTo = colCount): string => {
    const lo = Math.max(0, cFrom)
    const hi = Math.min(colCount, cTo)
    const out: string[] = [`<table class="wz-sheet-table" style="${tableStyle}"><colgroup>`]
    if (headings) out.push(`<col style="width:${ROW_HEADER_PX}px">`)
    // The columns not drawn are one spacer column each side, as wide as they are.
    if (lo > 0) out.push(`<col style="width:${colLeft[lo]}px">`)
    for (let i = lo; i < hi; i++) out.push(`<col style="width:${widths[i]}px">`)
    if (hi < colCount) out.push(`<col style="width:${colLeft[colCount] - colLeft[hi]}px">`)
    out.push('</colgroup>')
    if (headings) {
      out.push('<thead><tr><th class="wz-sheet-corner"></th>')
      if (lo > 0) out.push('<th class="wz-sheet-colgap"></th>')
      // Labels come from CSS (`content: attr(data-l)`), not text: find and
      // read-aloud walk the table's text, and "A" or "12" there is not the sheet.
      for (let i = lo; i < hi; i++) out.push(`<th data-l="${columnLetter(visibleCols[i])}"></th>`)
      if (hi < colCount) out.push('<th class="wz-sheet-colgap"></th>')
      out.push('</tr></thead>')
    }
    return out.join('')
  }
  const tableOpen = head()

  const heightOf = (r: number) => rowPx(sheet.rowDefs?.get(r)?.height ?? defaultHeight)
  const rowTop = new Float64Array(visibleRows.length + 1)
  for (let i = 0; i < visibleRows.length; i++) rowTop[i + 1] = rowTop[i] + heightOf(visibleRows[i])

  // ── Cells beside the drawn columns that make their row taller ──
  // A row grows to fit a wrapped cell or a large font, so with only some
  // columns drawn its height would depend on which: row 2 of a 273-column
  // survey was 130 px over columns A–AF and 286 px over CS–FD, and scrolling
  // sideways moved every row below it. Each such cell is drawn into the spacer
  // on its side as an invisible copy — its text from CSS (`attr(data-t)`), so
  // find, copy and read-aloud never see it — all copies in one grid cell, so
  // the spacer is as tall as the tallest and the row as tall as it is with
  // every column drawn. Merged cells are left out: a merge's height is shared
  // by its rows.
  const NO_GHOSTS: Array<[number, string]> = []
  const ghostCache = new Map<number, Array<[number, string]>>()
  const ghostsOf = (r: number): Array<[number, string]> => {
    // No styles (every CSV): nothing wraps and every font is the default.
    if (cells.size === 0) return NO_GHOSTS
    let list = ghostCache.get(r)
    if (list) return list
    list = []
    const declared = heightOf(r)
    for (let ci = 0; ci < colCount; ci++) {
      const c = visibleCols[ci]
      const cell = cellAt(r, c)
      if (!cell) continue
      if (spans.size > 0 && (spans.has(`${r},${c}`) || covered.has(`${r},${c}`))) continue
      if (pictureOf(cell)) continue
      const text = cell.richText?.length
        ? cell.richText.map(run => run.text).join('')
        : displayValue(valueAt(r, c), cell, is1904)
      if (!text) continue
      const style = cell.style
      const font = fontOf(style?.font)
      const ownPt = font.sizePt ?? 11
      let pt = ownPt
      for (const run of cell.richText ?? []) {
        const size = run.font?.size
        if (typeof size === 'number' && size > pt && size < 410) pt = size
      }
      const wrap = !!style?.alignment?.wrapText
      // One line is 1.25 em (.wz-sheet-table) plus the cell's bottom border;
      // a wrapped cell's text box is its width less 3 px padding a side and
      // the 1 px right border.
      const tall = pt * 1.25 * 96 / 72 + 1 > declared
        || (wrap && (text.includes('\n') || measure(text, font) > widths[ci] - 7))
      if (!tall) continue
      const css = `width:${widths[ci]}px;${fontCss(style?.font, theme)}${pt !== ownPt ? `;font-size:${pt}pt` : ''}`
      list.push([ci, `<div class="wz-ghost${wrap ? ' wz-wrap' : ''}" data-t="${escapeHtml(text)}" style="${escapeHtml(css)}"></div>`])
    }
    ghostCache.set(r, list)
    return list
  }

  // ── Rows [from, to), columns [cFrom, cTo) ──
  const drawRows = (from: number, to: number, cFrom = 0, cTo = colCount): string => {
  const html: string[] = []
  const lastDrawn = visibleRows[Math.min(to, visibleRows.length) - 1]
  const lo = Math.max(0, cFrom)
  const hi = Math.min(colCount, cTo)
  if (hi <= lo) return ''
  const firstRow = visibleRows[from]
  const firstCol = visibleCols[lo]
  const lastCol = visibleCols[hi - 1]
  const cut = lo > 0 || hi < colCount
  const gapCell = (ghosts: string[]) => (ghosts.length
    ? `<td class="wz-sheet-colgap"><div class="wz-ghosts" aria-hidden="true">${ghosts.join('')}</div></td>`
    : '<td class="wz-sheet-colgap"></td>')
  for (let ri = from; ri < Math.min(to, visibleRows.length); ri++) {
    const r = visibleRows[ri]
    html.push(`<tr data-r="${ri}" style="height:${heightOf(r)}px">${headings ? `<th data-l="${r + 1}"></th>` : ''}`)
    const ghosts = cut ? ghostsOf(r) : NO_GHOSTS
    if (lo > 0) html.push(gapCell(ghosts.filter(([ci]) => ci < lo).map(([, g]) => g)))
    for (let ci = lo; ci < hi; ci++) {
      const c = visibleCols[ci]
      let key = `${r},${c}`
      // Where (in the sheet) this cell's content and style come from: itself,
      // or — for the top-left cell drawn of a merge whose anchor is above or
      // left of the drawn block — the merge's anchor, carried into view.
      let srcR = r
      let srcC = c
      let span = spans.get(key)
      const owner = covered.get(key)
      if (owner !== undefined) {
        const [r0, c0] = owner.split(',').map(Number)
        if (r !== Math.max(r0, firstRow) || c !== Math.max(c0, firstCol)) continue
        srcR = r0; srcC = c0; key = owner
        span = spans.get(owner)
      }
      // Rows and columns this span covers among those being drawn.
      const rs = span ? countIn(visibleRows, r, Math.min(span.endRow, lastDrawn)) : 1
      const cs = span ? countIn(visibleCols, c, Math.min(span.endCol, lastCol)) : 1
      const cell = cellAt(srcR, srcC)
      const style = cell?.style
      const value = valueAt(srcR, srcC)
      const css: string[] = []

      // Edges this cell owns: right and bottom, plus top/left on the first
      // row/column, which no neighbour draws.
      const rightCol = span ? span.endCol : c
      const bottomRow = span ? span.endRow : r
      const nc = nextCol(rightCol)
      const nr = nextRow(bottomRow)
      const fill = fillColor(style, theme)
      const right = heavier(side(r, rightCol, 'right'), nc !== undefined ? side(r, nc, 'left') : null)
      const bottom = heavier(side(bottomRow, c, 'bottom'), nr !== undefined ? side(nr, c, 'top') : null)
      css.push(`border-right:${right?.css ?? grid(!!fill || (nc !== undefined && !!fillAt(r, nc)))}`)
      css.push(`border-bottom:${bottom?.css ?? grid(!!fill || (nr !== undefined && !!fillAt(nr, c)))}`)
      if (ri === 0) { const t = side(r, c, 'top'); if (t) css.push(`border-top:${t.css}`) }
      if (ci === 0) { const l = side(r, c, 'left'); if (l) css.push(`border-left:${l.css}`) }
      if (fill) css.push(`background:${fill}`)

      const font = fontCss(style?.font, theme)
      if (font) css.push(font)

      const align = style?.alignment
      const picture = pictureOf(cell)
      // A picture cell shows its picture only: never the #VALUE! or DISPIMG
      // formula Excel and WPS leave behind as its value.
      const text = picture ? '' : displayValue(value, cell, is1904)
      // A number too wide for its cell is shortened or shown as '#', as Excel
      // does, never cut to a different number; the full one is in the tooltip.
      let shown = text
      if ((typeof value === 'number' || value instanceof Date) && !cell?.richText?.length) {
        let room = -CELL_TEXT_INSET
        // The whole merge's width, wherever the drawn block cuts it.
        const at = colPos.get(srcC) ?? ci
        for (let i = at; i < at + (span?.cs ?? 1); i++) room += widths[i] ?? 0
        const numFmt = style?.numFmt
        const general = !numFmt || numFmt.toLowerCase() === 'general'
        shown = fitNumber(value, text, general, room, fontOf(style?.font), measure)
      }
      const numeric = typeof value === 'number' || value instanceof Date
        || (opts.csv && typeof value === 'string' && value !== '' && NUMERIC_TEXT.test(value.trim()))
      let h = align?.horizontal
      if (!h || h === 'general') h = numeric ? 'right' : typeof value === 'boolean' ? 'center' : 'left'
      if (h === 'centerContinuous') h = 'center'
      if (h === 'distributed') h = 'justify'
      if (h === 'right' || h === 'center' || h === 'justify') css.push(`text-align:${h}`)
      const v = align?.vertical
      css.push(`vertical-align:${v === 'center' || v === 'distributed' ? 'middle' : v === 'top' ? 'top' : 'bottom'}`)
      if (align?.indent) css.push(`padding-left:${Math.min(60, align.indent) * 9 + 3}px`)

      // Text runs over empty neighbours, as in Excel; anything else is clipped.
      const wrap = !!align?.wrapText
      const spill = !wrap && !span && !numeric && h === 'left' && text !== ''
        && (nc === undefined || !hasValue(r, nc))
      const pics = pictures.get(key)
      const cls = [wrap ? 'wz-wrap' : spill ? 'wz-spill' : '', pics || picture ? 'wz-anchor' : ''].filter(Boolean).join(' ')

      let inner: string
      if (picture) {
        // Fitted inside the cell (the whole merge), keeping its shape, as
        // Excel draws it; laid over the cell so it never makes the row taller.
        // Excel aligns it like the cell's value; "general" centres it.
        const at = colPos.get(srcC) ?? ci
        let w = -2
        for (let i = at; i < at + (span?.cs ?? 1); i++) w += widths[i] ?? 0
        let ht = -2
        for (let rr = srcR; rr <= (span ? span.endRow : srcR); rr++) if (rowIndex(rr) !== -1) ht += heightOf(rr)
        const x = align?.horizontal === 'left' || align?.horizontal === 'right' ? align.horizontal : 'center'
        const y = v === 'top' ? 'top' : v === 'center' || v === 'distributed' ? 'center' : 'bottom'
        inner = `<img class="wz-cell-img" alt="${escapeHtml(picture.description ?? '')}" src="${srcOf(picture)}" style="width:${Math.max(0, Math.round(w))}px;height:${Math.max(0, Math.round(ht))}px;object-fit:contain;object-position:${x} ${y}">`
      } else if (cell?.richText?.length) {
        inner = cell.richText
          .map(run => {
            const f = fontCss(run.font, theme)
            return f ? `<span style="${escapeHtml(f)}">${escapeHtml(run.text)}</span>` : escapeHtml(run.text)
          })
          .join('')
      } else {
        inner = escapeHtml(shown)
      }
      const link = cell?.hyperlink?.target
      if (link && /^(?:https?:|mailto:)/i.test(link.trim())) {
        inner = `<a href="${escapeHtml(link.trim())}" target="_blank" rel="noopener noreferrer">${inner}</a>`
      }

      if (pics) inner = pics.join('') + inner
      const spanAttrs = span ? `${rs > 1 ? ` rowspan="${rs}"` : ''}${cs > 1 ? ` colspan="${cs}"` : ''}` : ''
      const title = shown !== text ? ` title="${escapeHtml(text)}"` : ''
      html.push(`<td data-c="${ci}"${spanAttrs}${cls ? ` class="${cls}"` : ''}${title} style="${escapeHtml(css.join(';'))}">${inner}</td>`)
    }
    if (hi < colCount) html.push(gapCell(ghosts.filter(([ci]) => ci >= hi).map(([, g]) => g)))
    html.push('</tr>')
  }
  return html.join('')
  }

  return {
    empty: false,
    rowCount: visibleRows.length,
    rowNumbers: visibleRows,
    rowTop,
    columnCount: visibleCols.length + (headings ? 1 : 0),
    tableWidth: (headings ? ROW_HEADER_PX : 0) + colLeft[colCount],
    colLeft,
    tableOpen,
    head,
    rows: drawRows,
    textAt: (ri, ci) => {
      const r = visibleRows[ri]
      const c = visibleCols[ci]
      // No key string to build for a sheet without merges (every CSV): find's
      // index reads every cell through here.
      if (r === undefined || c === undefined || (covered.size > 0 && covered.has(`${r},${c}`))) return ''
      const cell = cellAt(r, c)
      if (pictureOf(cell)) return ''
      if (cell?.richText?.length) return cell.richText.map(run => run.text).join('')
      return displayValue(valueAt(r, c), cell, is1904)
    },
  }
}

/** Index of the sheet to show first: the one Excel had open, if visible. */
export function initialSheet(workbook: Workbook): number {
  const active = workbook.activeSheet ?? 0
  const visible = (i: number) => !!workbook.sheets[i] && !workbook.sheets[i].hidden && !workbook.sheets[i].veryHidden
  if (visible(active)) return active
  const first = workbook.sheets.findIndex((_, i) => visible(i))
  return first === -1 ? 0 : first
}
