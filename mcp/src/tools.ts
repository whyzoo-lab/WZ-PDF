/**
 * MCP tool definitions + implementations for WZ Reader.
 *
 * Each entry in `tools` is the public-facing schema Claude sees; the matching
 * function in `handlers` does the actual work. Keeping them paired here means
 * adding a new tool is a single edit in one file.
 *
 * All file paths are absolute (or relative to the MCP server's CWD). Outputs
 * are written to disk and the tool returns a short text summary suitable for
 * Claude to relay to the user.
 */

import { readFile, writeFile, realpath, stat, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { resolve, basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument, PDFFont, StandardFonts, rgb, degrees } from '@cantoo/pdf-lib'
// fontkit v2 with @cantoo/pdf-lib — the same pair as the app. The pdf-lib +
// @pdf-lib/fontkit pair this used subsets Noto Sans KR into a broken font
// program: the text still extracts, but glyphs such as 계약서 paint as blank
// space (tools.korean.test.ts).
import * as fontkit from 'fontkit'
import { pdfjs, pdfWorkerSrc } from './pdfjs.js'

import { convertHwpToPdf, convertToPdf, pdfNameFor } from './hwp.js'
import JSZip from 'jszip'
import { inflateBounded } from '../../src/services/ooxmlText.js'
import {
  DOCUMENT_EXTS, PICTURE_CELL, detectFormat, docxText, emlPictures, emlText, decodeText, pptxText, sheetPictures, sheetText,
  type DocFormat, type SheetText,
} from './docText.js'
import {
  MAX_PICTURE_BYTES, MAX_PICTURES, PictureMarks, pictureBlock, recognizePictures, runOcr, type OcrMode, type OcrPage, type Picture,
} from './ocr.js'

/** Pages one doc_get_text call recognizes at most; a few seconds each. */
const DEFAULT_OCR_MAX_PAGES = 20

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── Sandbox ─────────────────────────────────────────────────────────────────
// When the MCP server is deployed remotely (HTTP transport), all file paths
// passed by the caller MUST be confined to a single workspace directory.
// Otherwise any user with the URL can read/write arbitrary files on the host.
//
// Set MCP_SANDBOX_DIR to enable enforcement. When unset (local stdio mode)
// paths are honoured as-is — matching the original single-user behaviour.
const SANDBOX_DIR = process.env.MCP_SANDBOX_DIR
  ? realpathSync(resolve(process.env.MCP_SANDBOX_DIR))
  : null

/**
 * Refuse network (UNC) and device paths on Windows, as the app's `read-file`
 * does. Touching `\\host\share\x.pdf` makes this process open an SMB session —
 * the user's NTLM response goes to whoever runs `host` — and an output there
 * sends a document off the machine; the path comes from an agent that may be
 * relaying text it read out of a hostile document. A mapped drive letter still
 * works, and `MCP_ALLOW_UNC=1` allows shares for those who need them.
 */
const ALLOW_UNC = process.env.MCP_ALLOW_UNC === '1'
function assertLocalPath(abs: string, original: string): string {
  if (process.platform === 'win32' && !ALLOW_UNC && /^[\\/]{2}/.test(abs)) {
    throw new Error(`network (UNC) and device paths are not allowed (set MCP_ALLOW_UNC=1 to allow): ${original}`)
  }
  return abs
}

/** Resolve a caller-supplied path, clamped to the sandbox when configured. */
function lexicalSafePath(p: string): string {
  if (!p || typeof p !== 'string') throw new Error('invalid path')
  if (!SANDBOX_DIR) return assertLocalPath(resolve(p), p)
  // Treat caller paths as relative TO the sandbox so they can't escape via
  // absolute paths or `..`. After resolve, verify containment.
  const cleaned = p.replace(/^[A-Za-z]:[/\\]+/, '').replace(/^[/\\]+/, '')
  const abs = resolve(SANDBOX_DIR, cleaned)
  if (
    abs !== SANDBOX_DIR &&
    !abs.startsWith(SANDBOX_DIR + (process.platform === 'win32' ? '\\' : '/'))
  ) {
    throw new Error(`path escapes sandbox: ${p}`)
  }
  return abs
}

const MAX_DOCUMENT_BYTES = 500 * 1024 * 1024
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

function assertInsideSandbox(abs: string, original: string): void {
  if (!SANDBOX_DIR) return
  const separator = process.platform === 'win32' ? '\\' : '/'
  if (abs !== SANDBOX_DIR && !abs.startsWith(SANDBOX_DIR + separator)) {
    throw new Error(`path escapes sandbox: ${original}`)
  }
}

/** Resolve symlinks and bound file size before loading caller-controlled data. */
async function readInputFile(p: string, maxBytes = MAX_DOCUMENT_BYTES): Promise<Buffer> {
  const canonical = await realpath(lexicalSafePath(p))
  assertInsideSandbox(canonical, p)
  // A local link or junction may point at a share.
  assertLocalPath(canonical, p)
  const info = await stat(canonical)
  if (!info.isFile()) throw new Error(`not a regular file: ${p}`)
  if (info.size > maxBytes) {
    throw new Error(`file exceeds ${Math.round(maxBytes / 1024 / 1024)}MB limit`)
  }
  return readFile(canonical)
}

/**
 * Validate an output and its real parent to prevent sandbox symlink escapes.
 *
 * Outputs must be `.pdf`, and an existing file is only replaced when the caller
 * says so. Without the sandbox (the stdio server the installer ships) any path
 * was writable: text an agent read out of a hostile PDF could steer it into
 * "saving" over a user's thesis.docx, destroying it — the same
 * never-overwrite-silently rule the console converters keep with `-f`.
 */
async function resolveOutputPath(p: string, overwrite = false): Promise<string> {
  if (extname(p).toLowerCase() !== '.pdf') throw new Error(`output must be a .pdf file: ${p}`)
  const candidate = lexicalSafePath(p)
  // NTFS: `thesis.docx:a.pdf` has the extension .pdf, does not exist, and
  // writes a hidden stream onto thesis.docx. No colon past the drive letter.
  if (process.platform === 'win32' && candidate.slice(2).includes(':')) {
    throw new Error(`invalid output path: ${p}`)
  }
  let canonical: string
  try {
    canonical = await realpath(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = await realpath(dirname(candidate))
    assertInsideSandbox(parent, p)
    assertLocalPath(parent, p)
    return resolve(parent, basename(candidate))
  }
  assertInsideSandbox(canonical, p)
  assertLocalPath(canonical, p)
  if (!overwrite) throw new Error(`output already exists (pass overwrite: true to replace it): ${p}`)
  return canonical
}

// pdfjs needs `workerSrc` pointed at the legacy worker file. In Node it's not
// actually run in a Worker (no native Web Worker) — pdfjs spawns a fake worker
// on the main thread by dynamic-import()ing the worker module. That import
// requires a file:// URL on Windows (a bare `D:\…` path is rejected by the
// ESM loader), so we resolve to a path and convert via pathToFileURL.
;(
  pdfjs as unknown as { GlobalWorkerOptions: { workerSrc: string } }
).GlobalWorkerOptions.workerSrc = pdfWorkerSrc

// ── Common helpers ──────────────────────────────────────────────────────────

// Korean font location, first match wins. MCP_KOREAN_FONT_PATH overrides it
// (e.g. the standalone server on a remote host).
//
// The installed server lives in <install>/resources/mcp/, where no public/
// folder exists — that default alone made every Korean watermark or page
// number fail with ENOENT in the shipped app. It reads the app's own copy out
// of app.asar instead: the server runs on the app binary (ELECTRON_RUN_AS_NODE),
// whose fs reads inside an asar, so the installer carries the font once.
// In a checkout both src/ and the build/mcp bundle sit two levels below public/;
// mcp's own tsc output (dist/mcp/src/, see tsconfig.json) sits four.
const KOREAN_FONT_CANDIDATES = process.env.MCP_KOREAN_FONT_PATH
  ? [resolve(process.env.MCP_KOREAN_FONT_PATH)]
  : [
      resolve(__dirname, '../app.asar/dist/fonts/NotoSansKR-Regular.otf'),
      resolve(__dirname, '../../public/fonts/NotoSansKR-Regular.otf'),
      resolve(__dirname, '../../../../public/fonts/NotoSansKR-Regular.otf'),
    ]

let _koFontBytes: Buffer | null = null
async function getKoreanFontBytes(): Promise<Buffer> {
  if (_koFontBytes) return _koFontBytes
  for (const path of KOREAN_FONT_CANDIDATES) {
    try {
      _koFontBytes = await readFile(path)
      return _koFontBytes
    } catch { /* try the next location */ }
  }
  throw new Error(
    `Korean font (NotoSansKR-Regular.otf) not found. Looked in: ${KOREAN_FONT_CANDIDATES.join(', ')}. ` +
    'Set MCP_KOREAN_FONT_PATH to its location.',
  )
}

function hasNonLatin(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) return true
  return false
}

async function loadPdf(file: string): Promise<{ doc: PDFDocument; bytes: Uint8Array }> {
  const bytes = await readInputFile(file)
  const doc = await PDFDocument.load(bytes)
  return { doc, bytes }
}

/**
 * pdf-lib yields to a timer every 50 objects by default, to keep a page's UI
 * responsive. A server has no UI, and on Windows each yield costs ~10 ms: a
 * split page of a font-heavy PDF (~7,000 objects) took 1.6 s to save, 0.2 s
 * of it work. Same bytes either way.
 */
const SAVE_OPTIONS = { objectsPerTick: Infinity }

async function savePdf(doc: PDFDocument, out: string, overwrite?: boolean): Promise<string> {
  const abs = await resolveOutputPath(out, overwrite === true)
  const bytes = await doc.save(SAVE_OPTIONS)
  await writeFile(abs, bytes)
  return abs
}

/** Embed Helvetica + Noto Sans KR (lazy) and return a per-text picker. */
async function dualFont(doc: PDFDocument) {
  const helvetica = await doc.embedFont(StandardFonts.Helvetica)
  let ko: PDFFont | null = null
  const ensureKo = async (): Promise<PDFFont> => {
    if (ko) return ko
    doc.registerFontkit(fontkit)
    const bytes = await getKoreanFontBytes()
    ko = await doc.embedFont(bytes, { subset: true })
    return ko
  }
  return async (text: string): Promise<PDFFont> => (hasNonLatin(text) ? ensureKo() : helvetica)
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim())
  if (!m) return [0, 0, 0]
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255]
}

// ── Tool: pdf_info ──────────────────────────────────────────────────────────

async function pdfInfo(args: { file: string }): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const pages = doc.getPages()
  const sizes = pages.map((p, i) => {
    const { width, height } = p.getSize()
    return `  Page ${i + 1}: ${width.toFixed(0)} × ${height.toFixed(0)} pt`
  })
  const title = doc.getTitle() ?? '(none)'
  const author = doc.getAuthor() ?? '(none)'
  const subject = doc.getSubject() ?? '(none)'
  return [
    `File: ${args.file}`,
    `Pages: ${pages.length}`,
    `Title: ${title}`,
    `Author: ${author}`,
    `Subject: ${subject}`,
    ...sizes.slice(0, 10),
    ...(sizes.length > 10 ? [`  … and ${sizes.length - 10} more`] : []),
  ].join('\n')
}

// ── Tool: pdf_get_text ──────────────────────────────────────────────────────

async function pdfGetText(args: { file: string; pages?: number[] }): Promise<string> {
  return pdfTextFromBytes(await readInputFile(args.file), args.pages)
}

interface PageText { page: number; text: string }

async function pdfTextFromBytes(bytes: Uint8Array, pages?: number[]): Promise<string> {
  return (await pdfPageTexts(bytes, pages)).map(s => `── Page ${s.page} ──\n${s.text}`).join('\n\n')
}

/** Each requested page's text layer, in order. */
async function pdfPageTexts(bytes: Uint8Array, pages?: number[]): Promise<PageText[]> {
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    useSystemFonts: true,
  })
  const pdf = await loadingTask.promise
  try {
    const targetPages = pages ?? Array.from({ length: pdf.numPages }, (_, i) => i + 1)

    const sections: PageText[] = []
    for (const pageNum of targetPages) {
      if (pageNum < 1 || pageNum > pdf.numPages) continue
      const page = await pdf.getPage(pageNum)
      const content = await page.getTextContent()
      const text = content.items
        .map(item => ('str' in item ? item.str : ''))
        .join(' ')
        .trim()
      sections.push({ page: pageNum, text })
    }
    return sections
  } finally {
    await loadingTask.destroy()
  }
}

// ── Tool: pdf_search ────────────────────────────────────────────────────────

async function pdfSearch(args: {
  file: string
  query: string
  caseSensitive?: boolean
}): Promise<string> {
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) throw new Error('query must not be empty')
  const bytes = await readInputFile(args.file)
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    useSystemFonts: true,
  })
  const pdf = await loadingTask.promise

  try {
    const needle = args.caseSensitive ? query : query.toLowerCase()
    const hits: string[] = []
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p)
      const content = await page.getTextContent()
      const text = content.items.map(it => ('str' in it ? it.str : '')).join(' ')
      const haystack = args.caseSensitive ? text : text.toLowerCase()
      let from = 0
      while (true) {
        const idx = haystack.indexOf(needle, from)
        if (idx < 0) break
        const ctxStart = Math.max(0, idx - 40)
        const ctxEnd = Math.min(text.length, idx + needle.length + 40)
        const snippet = text.slice(ctxStart, ctxEnd).replace(/\s+/g, ' ').trim()
        hits.push(`p.${p}: …${snippet}…`)
        from = idx + needle.length
      }
    }
    if (hits.length === 0) return `No matches for "${query}".`
    return `${hits.length} match(es) for "${query}":\n${hits.join('\n')}`
  } finally {
    await loadingTask.destroy()
  }
}

// ── Tool: pdf_add_watermark ─────────────────────────────────────────────────

async function pdfAddWatermark(args: {
  file: string
  output: string
  overwrite?: boolean
  text: string
  fontSize?: number
  color?: string
  opacity?: number
  rotation?: number
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const pickFont = await dualFont(doc)
  const font = await pickFont(args.text)
  const fontSize = args.fontSize ?? 60
  const [r, g, b] = hexToRgb(args.color ?? '#888888')
  const opacity = args.opacity ?? 0.3
  const rot = args.rotation ?? -30

  for (const page of doc.getPages()) {
    const { width, height } = page.getSize()
    const textWidth = font.widthOfTextAtSize(args.text, fontSize)
    page.drawText(args.text, {
      x: (width - textWidth) / 2,
      y: height / 2 - fontSize / 2,
      size: fontSize,
      font,
      color: rgb(r, g, b),
      opacity,
      rotate: degrees(rot),
    })
  }
  const path = await savePdf(doc, args.output, args.overwrite)
  return `Watermarked ${doc.getPageCount()} page(s) → ${path}`
}

// ── Tool: pdf_add_stamp ─────────────────────────────────────────────────────

async function pdfAddStamp(args: {
  file: string
  output: string
  overwrite?: boolean
  image: string // path to PNG/JPG
  page: number
  x: number // PDF points from left
  y: number // PDF points from BOTTOM (pdf-lib convention)
  width: number
  height: number
  rotation?: number
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const imgBytes = await readInputFile(args.image, MAX_IMAGE_BYTES)

  // Validate by magic bytes, not just the filename extension — prevents
  // embedding a renamed non-image (or hostile payload) and gives a clear
  // error instead of pdf-lib throwing an opaque parse failure.
  const isPng =
    imgBytes[0] === 0x89 && imgBytes[1] === 0x50 && imgBytes[2] === 0x4e && imgBytes[3] === 0x47
  const isJpg = imgBytes[0] === 0xff && imgBytes[1] === 0xd8 && imgBytes[2] === 0xff
  if (!isPng && !isJpg) {
    throw new Error('image must be a PNG or JPEG (validated by file signature)')
  }
  const image = isJpg ? await doc.embedJpg(imgBytes) : await doc.embedPng(imgBytes)
  const page = doc.getPage(args.page - 1)
  page.drawImage(image, {
    x: args.x,
    y: args.y,
    width: args.width,
    height: args.height,
    rotate: degrees(args.rotation ?? 0),
  })
  const path = await savePdf(doc, args.output, args.overwrite)
  return `Stamped page ${args.page} → ${path}`
}

// ── Tool: pdf_add_text_overlay ──────────────────────────────────────────────

async function pdfAddTextOverlay(args: {
  file: string
  output: string
  overwrite?: boolean
  page: number
  x: number
  y: number // pdf-lib bottom-up origin
  width: number
  height: number
  text: string
  fontSize?: number
  color?: string // text color, default #000000
  background?: string // hidden underlying text, default #FFFFFF
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const pickFont = await dualFont(doc)
  const font = await pickFont(args.text)
  const page = doc.getPage(args.page - 1)
  const [br, bg, bb] = hexToRgb(args.background ?? '#FFFFFF')
  const [fr, fg, fb] = hexToRgb(args.color ?? '#000000')
  const fontSize = args.fontSize ?? Math.max(8, args.height * 0.7)

  page.drawRectangle({
    x: args.x,
    y: args.y,
    width: args.width,
    height: args.height,
    color: rgb(br, bg, bb),
  })
  page.drawText(args.text, {
    x: args.x + 2,
    y: args.y + args.height * 0.2,
    size: fontSize,
    font,
    color: rgb(fr, fg, fb),
  })
  const path = await savePdf(doc, args.output, args.overwrite)
  return `Text overlay added on page ${args.page} → ${path}`
}

// ── Tool: pdf_split ─────────────────────────────────────────────────────────

/**
 * Split ranges as given: "1-3,5", or a list of such parts (["1-3", 5]) —
 * agents pass both, and a list used to fail with "split is not a function".
 */
function rangeText(ranges: unknown): string | undefined {
  if (ranges === undefined || ranges === null || ranges === '') return undefined
  if (typeof ranges === 'string') return ranges
  if (typeof ranges === 'number') return String(ranges)
  if (Array.isArray(ranges) && ranges.every(r => typeof r === 'string' || typeof r === 'number')) return ranges.join(',')
  throw new Error('ranges must be a string like "1-3,5,10-12" or a list of such parts')
}

/**
 * Make an output folder, checked as an output file is: the sandbox and the
 * UNC rule apply to the folder and to the nearest folder that already exists
 * (a link there may point elsewhere). Returns the folder's real path.
 */
async function ensureOutputDir(dir: string): Promise<string> {
  const abs = lexicalSafePath(dir)
  if (process.platform === 'win32' && abs.slice(2).includes(':')) throw new Error(`invalid output folder: ${dir}`)
  let existing = abs
  for (;;) {
    try {
      const real = await realpath(existing)
      assertInsideSandbox(real, dir)
      assertLocalPath(real, dir)
      if (!(await stat(real)).isDirectory()) throw new Error(`not a folder: ${dir}`)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const up = dirname(existing)
      if (up === existing) throw error
      existing = up
    }
  }
  if (existing !== abs) await mkdir(abs, { recursive: true })
  const real = await realpath(abs)
  assertInsideSandbox(real, dir)
  assertLocalPath(real, dir)
  return real
}

async function pdfSplit(args: {
  file: string
  outputDir: string
  overwrite?: boolean
  ranges?: unknown // "1-3,5,10-12" or ["1-3", 5] — if omitted, splits each page into its own file
}): Promise<string> {
  const rangeSpec = rangeText(args.ranges)
  const { doc } = await loadPdf(args.file)
  const total = doc.getPageCount()
  const base = basename(args.file, '.pdf')

  type Range = { name: string; pages: number[] }
  const ranges: Range[] = []

  if (!rangeSpec) {
    for (let p = 1; p <= total; p++) {
      ranges.push({ name: `${base}_p${p}.pdf`, pages: [p] })
    }
  } else {
    const parts = rangeSpec
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    for (const part of parts) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(part)
      if (!m) throw new Error(`invalid range: ${part}`)
      const a = Number(m[1])
      const b = m[2] ? Number(m[2]) : a
      const lo = Math.min(a, b),
        hi = Math.max(a, b)
      const pages: number[] = []
      // Clamped before the loop: "1-99999999999" used to spin through every
      // number and hang the server (every session of it, over HTTP).
      for (let p = Math.max(lo, 1); p <= Math.min(hi, total); p++) pages.push(p)
      ranges.push({ name: `${base}_${lo}-${hi}.pdf`, pages })
    }
  }

  // Only once the ranges are known to be good: a failed call leaves no folder.
  const outputDir = await ensureOutputDir(args.outputDir)
  const written: string[] = []
  for (const r of ranges) {
    const out = await PDFDocument.create()
    const copied = await out.copyPages(
      doc,
      r.pages.map(p => p - 1),
    )
    copied.forEach(p => out.addPage(p))
    const bytes = await out.save(SAVE_OPTIONS)
    const path = await resolveOutputPath(join(outputDir, r.name), args.overwrite === true)
    await writeFile(path, bytes)
    written.push(path)
  }
  return `Wrote ${written.length} file(s):\n${written.map(p => `  ${p}`).join('\n')}`
}

// ── Tool: pdf_merge ─────────────────────────────────────────────────────────

async function pdfMerge(args: { files: string[]; output: string; overwrite?: boolean }): Promise<string> {
  if (!args.files?.length) throw new Error('files[] is empty')
  const out = await PDFDocument.create()
  for (const f of args.files) {
    const bytes = await readInputFile(f)
    const src = await PDFDocument.load(bytes)
    const copied = await out.copyPages(src, src.getPageIndices())
    copied.forEach(p => out.addPage(p))
  }
  const path = await savePdf(out, args.output, args.overwrite)
  return `Merged ${args.files.length} file(s) (${out.getPageCount()} pages) → ${path}`
}

// ── Tool: pdf_delete_pages ──────────────────────────────────────────────────

async function pdfDeletePages(args: {
  file: string
  output: string
  overwrite?: boolean
  pages: number[]
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  // Remove in descending order so indices stay valid.
  const sorted = [...args.pages].sort((a, b) => b - a)
  for (const p of sorted) {
    if (p >= 1 && p <= doc.getPageCount()) doc.removePage(p - 1)
  }
  const path = await savePdf(doc, args.output, args.overwrite)
  return `Deleted ${args.pages.length} page(s) → ${path} (${doc.getPageCount()} remaining)`
}

// ── Tool: pdf_reorder_pages ─────────────────────────────────────────────────

async function pdfReorderPages(args: {
  file: string
  output: string
  overwrite?: boolean
  newOrder: number[]
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const total = doc.getPageCount()
  if (args.newOrder.length !== total) {
    throw new Error(`newOrder must have ${total} entries, got ${args.newOrder.length}`)
  }
  const fresh = await PDFDocument.create()
  const copied = await fresh.copyPages(
    doc,
    args.newOrder.map(p => p - 1),
  )
  copied.forEach(p => fresh.addPage(p))
  const path = await savePdf(fresh, args.output, args.overwrite)
  return `Reordered ${total} pages → ${path}`
}

// ── Tool: pdf_insert_blank ──────────────────────────────────────────────────

async function pdfInsertBlank(args: {
  file: string
  output: string
  overwrite?: boolean
  afterPage: number // 0 to prepend
  width?: number // PDF points; defaults to A4
  height?: number
}): Promise<string> {
  const { doc } = await loadPdf(args.file)
  const w = args.width ?? 595
  const h = args.height ?? 842
  doc.insertPage(args.afterPage, [w, h])
  const path = await savePdf(doc, args.output, args.overwrite)
  return `Inserted blank page after position ${args.afterPage} → ${path}`
}

// ── Registry ────────────────────────────────────────────────────────────────

export const tools = [
  {
    name: 'pdf_info',
    description: 'Get page count, dimensions, and metadata for a PDF.',
    inputSchema: {
      type: 'object',
      properties: { file: { type: 'string', description: 'Absolute path to the PDF.' } },
      required: ['file'],
    },
  },
  {
    name: 'pdf_get_text',
    description: 'Extract text content from a PDF. Optionally limit to specific pages.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path to the PDF.' },
        pages: {
          type: 'array',
          items: { type: 'number' },
          description: 'Page numbers (1-based). Omit for all.',
        },
      },
      required: ['file'],
    },
  },
  {
    name: 'pdf_search',
    description:
      'Search for a query string across all pages; returns matches with surrounding context.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        query: { type: 'string', description: 'Text to search for.' },
        caseSensitive: { type: 'boolean', description: 'Default false.' },
      },
      required: ['file', 'query'],
    },
  },
  {
    name: 'pdf_add_watermark',
    description: 'Apply a diagonal text watermark to every page. Korean supported.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string', description: 'Output PDF path.' },
        text: { type: 'string' },
        fontSize: { type: 'number', description: 'PDF points, default 60.' },
        color: { type: 'string', description: 'Hex color, default #888888.' },
        opacity: { type: 'number', description: '0–1, default 0.3.' },
        rotation: { type: 'number', description: 'Degrees, default -30.' },
      },
      required: ['file', 'output', 'text'],
    },
  },
  {
    name: 'pdf_add_stamp',
    description: 'Place a PNG/JPG image (stamp/signature) at a specific position on a page.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string' },
        image: { type: 'string', description: 'Path to PNG or JPG.' },
        page: { type: 'number', description: '1-based page number.' },
        x: { type: 'number', description: 'PDF points from left.' },
        y: { type: 'number', description: 'PDF points from BOTTOM (pdf-lib origin).' },
        width: { type: 'number' },
        height: { type: 'number' },
        rotation: { type: 'number', description: 'Degrees, default 0.' },
      },
      required: ['file', 'output', 'image', 'page', 'x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'pdf_add_text_overlay',
    description:
      'Cover an area with a filled rectangle and draw new text on top (WZ Reader textEdit). Korean supported.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string' },
        page: { type: 'number', description: '1-based.' },
        x: { type: 'number' },
        y: { type: 'number', description: 'PDF points from BOTTOM.' },
        width: { type: 'number' },
        height: { type: 'number' },
        text: { type: 'string' },
        fontSize: { type: 'number' },
        color: { type: 'string', description: 'Hex, default #000000.' },
        background: { type: 'string', description: 'Hex, default #FFFFFF.' },
      },
      required: ['file', 'output', 'page', 'x', 'y', 'width', 'height', 'text'],
    },
  },
  {
    name: 'pdf_split',
    description: 'Split a PDF into multiple files. With no ranges, each page becomes its own file.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        outputDir: { type: 'string', description: 'Folder to write the output PDFs to; created if it does not exist.' },
        ranges: {
          type: 'string',
          description: 'Comma-separated ranges, e.g. "1-3,5,10-12" (a list of parts such as ["1-3", "5"] works too). Omit to split per page.',
        },
      },
      required: ['file', 'outputDir'],
    },
  },
  {
    name: 'pdf_merge',
    description: 'Concatenate multiple PDFs in the given order.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'PDF paths in merge order.',
        },
        output: { type: 'string' },
      },
      required: ['files', 'output'],
    },
  },
  {
    name: 'pdf_delete_pages',
    description: 'Remove specified pages and save the result.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string' },
        pages: { type: 'array', items: { type: 'number' }, description: '1-based page numbers.' },
      },
      required: ['file', 'output', 'pages'],
    },
  },
  {
    name: 'pdf_reorder_pages',
    description: 'Rearrange pages. newOrder length must match total pages.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string' },
        newOrder: {
          type: 'array',
          items: { type: 'number' },
          description: '1-based permutation of all pages.',
        },
      },
      required: ['file', 'output', 'newOrder'],
    },
  },
  {
    name: 'pdf_insert_blank',
    description: 'Insert a blank page after the given position (0 to prepend).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        output: { type: 'string' },
        afterPage: { type: 'number', description: '0-based: 0 prepends, N inserts after page N.' },
        width: { type: 'number', description: 'PDF points; default A4 width 595.' },
        height: { type: 'number', description: 'PDF points; default A4 height 842.' },
      },
      required: ['file', 'output', 'afterPage'],
    },
  },
  {
    name: 'doc_get_text',
    description:
      'Read the text of any document WZ Reader opens: PDF, HWP/HWPX, Word (.docx), PowerPoint (.pptx, '
      + 'slide by slide with speaker notes), Excel/ODS/CSV/TSV/PSV (sheet by sheet, cells tab-separated, paged '
      + 'by rows), Markdown, e-mail (.eml) and pictures (PNG, JPEG, TIFF, …). Text in pictures is read '
      + 'by OCR (Korean and English): by default scanned pages and pictures without text are recognized; '
      + 'ocr: "images" also reads the text inside pictures, charts and screenshots placed in a document, '
      + 'marked [OCR: …] … [/OCR] where they stand. HWP and OCR need the WZ Reader desktop app.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path to the document.' },
        pages: {
          type: 'array',
          items: { type: 'number' },
          description: 'PDF/HWP: 1-based pages. PowerPoint: 1-based slides. Omit for all.',
        },
        sheet: {
          type: ['string', 'number'],
          description: 'Spreadsheets: sheet name or 1-based index. Omit for every visible sheet.',
        },
        startRow: { type: 'number', description: 'Spreadsheets: 1-based first row. Default 1.' },
        maxRows: { type: 'number', description: 'Spreadsheets: rows per sheet. Default 500.' },
        notes: { type: 'boolean', description: 'PowerPoint: include speaker notes. Default true.' },
        ocr: {
          type: 'string',
          enum: ['off', 'auto', 'images'],
          description: 'auto (default): OCR pages and pictures that have no text of their own (scans, '
            + 'image-only documents). images: also the text inside pictures in documents that have text. '
            + 'off: never. OCR takes a few seconds per page or picture.',
        },
        ocrMaxPages: {
          type: 'number',
          description: `PDF/HWP/pictures: pages recognized in one call, default ${DEFAULT_OCR_MAX_PAGES}. `
            + 'The rest are listed so you can call again with pages.',
        },
      },
      required: ['file'],
    },
  },
  {
    name: 'doc_info',
    description:
      'Describe a document: its format, and pages, slides (and which are hidden), sheets (with row '
      + 'counts), or an e-mail\'s subject, sender and attachments.',
    inputSchema: {
      type: 'object',
      properties: { file: { type: 'string', description: 'Absolute path to the document.' } },
      required: ['file'],
    },
  },
  {
    name: 'doc_to_pdf',
    description:
      'Convert a document to PDF exactly as the WZ Reader app saves it: HWP/HWPX, Word, PowerPoint '
      + '(one slide per page, hidden slides left out), Excel/ODS/CSV/TSV/PSV (every visible sheet, as Excel '
      + 'saves a PDF), Markdown, e-mail and images. Text stays selectable, so pdf_get_text and '
      + 'pdf_search work on the result. Requires the WZ Reader desktop app.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path to the document.' },
        output: { type: 'string', description: 'Where to write the PDF. Defaults to the same name beside the input.' },
      },
      required: ['file'],
    },
  },
  {
    name: 'hwp_to_pdf',
    description:
      'Convert a Korean HWP or HWPX document to PDF. The result carries a real selectable text layer, '
      + 'so pdf_get_text and pdf_search work on it afterwards. Requires the WZ Reader desktop app.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path to the .hwp or .hwpx document.' },
        output: { type: 'string', description: 'Where to write the PDF. Defaults to the same name beside the input.' },
      },
      required: ['file'],
    },
  },
]

/**
 * Convert a Korean HWP/HWPX document to PDF.
 *
 * Delegates to the desktop app (see hwp.ts) because the conversion needs a
 * browser canvas. The resulting PDF carries a selectable text layer, so
 * `pdf_get_text` and `pdf_search` work on the output directly.
 */
async function hwpToPdf(args: Record<string, unknown>): Promise<string> {
  const file = String(args.file ?? '')
  if (!file) throw new Error('file is required')

  // Validated exactly like every other input: real path, inside the sandbox,
  // a regular file, and bounded in size.
  const input = await realpath(lexicalSafePath(file))
  assertInsideSandbox(input, file)
  const info = await stat(input)
  if (!info.isFile()) throw new Error(`not a regular file: ${file}`)
  if (info.size > MAX_DOCUMENT_BYTES) {
    throw new Error(`file exceeds ${Math.round(MAX_DOCUMENT_BYTES / 1024 / 1024)}MB limit`)
  }
  const ext = extname(input).toLowerCase()
  if (ext !== '.hwp' && ext !== '.hwpx') throw new Error(`not a HWP/HWPX document: ${file}`)

  const requested = args.output
    ? String(args.output)
    : join(dirname(input), pdfNameFor(input))
  const output = await resolveOutputPath(requested, args.overwrite === true)

  const result = await convertHwpToPdf(input, output)
  return `Converted ${basename(input)} -> ${result.outputPath} `
    + `(${Math.round(result.bytes / 1024)} KB, selectable text)`
}

// ── Tools: any document ─────────────────────────────────────────────────────

/** Read a caller's document after the same checks as every other input. */
async function readDocument(file: string): Promise<{ path: string; bytes: Buffer; format: DocFormat }> {
  if (!file) throw new Error('file is required')
  const path = await realpath(lexicalSafePath(file))
  assertInsideSandbox(path, file)
  const ext = extname(path).toLowerCase().slice(1)
  if (!DOCUMENT_EXTS.includes(ext)) {
    throw new Error(`not a document WZ Reader opens (.${ext}); accepted: ${DOCUMENT_EXTS.map(e => '.' + e).join(' ')}`)
  }
  const bytes = await readInputFile(file)
  return { path, bytes, format: detectFormat(path, bytes) }
}

/** HWP text, page by page: the app converts it (with its text layer) and pdfjs reads that. */
async function hwpPageTexts(path: string, pages?: number[]): Promise<PageText[]> {
  const scratch = await mkdtemp(join(tmpdir(), 'wzpdf-mcp-text-'))
  try {
    const pdf = join(scratch, pdfNameFor(path))
    await convertToPdf(path, pdf, '--hwp2pdf')
    return await pdfPageTexts(await readFile(pdf), pages)
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`

// ── OCR in doc_get_text ─────────────────────────────────────────────────────

type OcrOption = 'off' | OcrMode

function ocrOption(args: Record<string, unknown>): OcrOption {
  const v = args.ocr
  if (v === undefined || v === null) return 'auto'
  if (v === 'off' || v === 'auto' || v === 'images') return v
  throw new Error('ocr must be "off", "auto" or "images"')
}

function ocrMaxPages(args: Record<string, unknown>): number {
  const v = args.ocrMaxPages
  if (v === undefined || v === null) return DEFAULT_OCR_MAX_PAGES
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error('ocrMaxPages must be a positive whole number')
  return v
}

const ocrUnavailable = (error: unknown) =>
  `(OCR unavailable: ${error instanceof Error ? error.message : String(error)})`

/**
 * A PDF's or HWP's pages, with what OCR found: a page without text of its own
 * is read by OCR ('auto' and 'images'); in 'images' mode, the text in the
 * pictures of the other pages follows their own text.
 */
async function pagesWithOcr(path: string, sections: PageText[], mode: OcrOption, maxPages: number): Promise<string> {
  const notes: string[] = []
  const byPage = new Map<number, OcrPage>()
  const wanted = mode === 'off' ? [] : sections.filter(s => mode === 'images' || !s.text).map(s => s.page)
  if (wanted.length) {
    try {
      const [result] = await runOcr([{ path, pages: wanted, mode: mode as OcrMode, maxPages }])
      if (result?.error) notes.push(`(OCR failed: ${result.error})`)
      for (const p of result?.pages ?? []) byPage.set(p.page, p)
      if (result?.pending.length) {
        notes.push(`(OCR stopped after ${maxPages} pages; pages ${result.pending.join(', ')} still need it — `
          + `call again with pages: [${result.pending.slice(0, maxPages).join(', ')}])`)
      }
    } catch (error) {
      notes.push(ocrUnavailable(error))
    }
  }
  const out = sections.map(s => {
    const ocr = byPage.get(s.page)
    if (s.text) {
      const extra = ocr?.lines.length ? `\n${pictureBlock(ocr.lines, 'pictures on this page')}` : ''
      return `── Page ${s.page} ──\n${s.text}${extra}`
    }
    if (ocr) return `── Page ${s.page} (OCR) ──\n${ocr.lines.join('\n') || '(no text found)'}`
    return `── Page ${s.page} ──\n(no text layer${mode === 'off' ? ' — a scanned page; read it with ocr: "auto"' : ''})`
  })
  return [...out, ...notes].join('\n\n')
}

/** A picture file — or each page of a TIFF / picture ZIP — read by OCR. */
async function imageText(path: string, pages: number[] | undefined, mode: OcrOption, maxPages: number): Promise<string> {
  if (mode === 'off') throw new Error('a picture has no text of its own; read it with ocr: "auto"')
  const [result] = await runOcr([{ path, pages, mode: 'auto', maxPages }])
  if (!result) throw new Error('OCR returned nothing')
  if (result.error) throw new Error(`OCR failed: ${result.error}`)
  const body = result.numPages === 1
    ? (result.pages[0]?.lines.join('\n') || '(no text found)')
    : result.pages.map(p => `── Page ${p.page} (OCR) ──\n${p.lines.join('\n') || '(no text found)'}`).join('\n\n')
  const pending = result.pending.length
    ? `\n\n(OCR stopped after ${maxPages} pages; pages ${result.pending.join(', ')} still need it — `
      + `call again with pages: [${result.pending.slice(0, maxPages).join(', ')}])`
    : ''
  return body + pending
}

/** The pictures `parts` of an Office file, as stored in its zip. */
async function zipPictures(bytes: Uint8Array, parts: string[]): Promise<Picture[]> {
  if (parts.length === 0) return []
  const zip = await JSZip.loadAsync(bytes)
  const out: Picture[] = []
  for (const part of parts) {
    const file = zip.file(part)
    if (!file) continue
    // Refused here, while inflating: recognizePictures only sees what got out.
    try {
      out.push({ key: part, bytes: await inflateBounded(file, MAX_PICTURE_BYTES) })
    } catch {
      out.push({ key: part, bytes: new Uint8Array() })
    }
  }
  return out
}

/** Recognize pictures; notes say what could not be read. */
async function picturesText(pictures: Picture[]): Promise<{ text: Map<string, string[]>; notes: string[] }> {
  if (pictures.length === 0) return { text: new Map(), notes: [] }
  try {
    const { text, skipped, failed } = await recognizePictures(pictures)
    const notes: string[] = []
    if (skipped) notes.push(`(${skipped} picture(s) not read: a format OCR cannot read (EMF, WMF, SVG), too large, or over ${MAX_PICTURES} in one call)`)
    if (failed) notes.push(`(${failed} picture(s) could not be recognized)`)
    return { text, notes }
  } catch (error) {
    return { text: new Map(), notes: [ocrUnavailable(error)] }
  }
}

async function docGetText(args: Record<string, unknown>): Promise<string> {
  const { path, bytes, format } = await readDocument(String(args.file ?? ''))
  const pages = Array.isArray(args.pages) ? args.pages.map(Number).filter(n => Number.isInteger(n)) : undefined
  const mode = ocrOption(args)
  const maxPages = ocrMaxPages(args)
  const withNotes = (text: string, notes: string[]) => [text, ...notes].join('\n\n')
  switch (format) {
    case 'pdf':
      return pagesWithOcr(path, await pdfPageTexts(bytes, pages), mode, maxPages)
    case 'hwp':
      return pagesWithOcr(path, await hwpPageTexts(path, pages), mode, maxPages)
    case 'image':
      return imageText(path, pages, mode, maxPages)
    case 'docx': {
      if (mode === 'off') return (await docxText(bytes)).text || '(no text)'
      // 'auto' reads the pictures only when the document has no text — a scan
      // pasted into Word; 'images' reads every picture, where it stands.
      const marks = new PictureMarks()
      const { text } = await docxText(bytes, marks.mark)
      const plain = PictureMarks.strip(text)
      const parts = mode === 'images' || !plain ? marks.partsIn(text) : []
      if (parts.length === 0) return plain || '(no text)'
      const read = await picturesText(await zipPictures(bytes, parts))
      return withNotes(marks.fill(text, read.text) || '(no text)', read.notes)
    }
    case 'pptx': {
      const withSpeakerNotes = args.notes !== false
      const marks = mode === 'off' ? null : new PictureMarks()
      const slides = (await pptxText(bytes, marks?.mark)).filter(s => !pages || pages.includes(s.number))
      let read: { text: Map<string, string[]>; notes: string[] } = { text: new Map(), notes: [] }
      if (marks) {
        // 'auto': pictures of slides that have no text; 'images': all of them.
        const parts = [...new Set(slides
          .filter(s => mode === 'images' || !PictureMarks.strip(s.text))
          .flatMap(s => marks.partsIn(s.text)))]
        read = await picturesText(await zipPictures(bytes, parts))
      }
      const body = slides.map(s => [
        `── Slide ${s.number}${s.hidden ? ' (hidden)' : ''} ──`,
        (marks ? marks.fill(s.text, read.text) : s.text) || '(no text)',
        withSpeakerNotes && s.notes ? `[Notes]\n${s.notes}` : '',
      ].filter(Boolean).join('\n')).join('\n\n')
      return withNotes(body, read.notes)
    }
    case 'sheet': {
      const sheet = typeof args.sheet === 'number' || typeof args.sheet === 'string' ? args.sheet : undefined
      const sheets = await sheetText(bytes, basename(path), {
        sheet,
        startRow: typeof args.startRow === 'number' ? args.startRow : undefined,
        maxRows: typeof args.maxRows === 'number' ? args.maxRows : undefined,
      })
      // 'auto' reads a sheet's pictures only when it has no text of its own
      // (a picture cell's PICTURE_CELL mark is not text); 'images', always.
      const wanted = (s: SheetText) => mode === 'images' || (mode === 'auto' && !s.text.split(PICTURE_CELL).join('').trim())
      // Pictures drawn over a sheet follow its first rows, once — not every
      // window of them. Pictures placed in cells follow the rows they are in.
      const placed = mode === 'off' ? new Map<string, string[]>() : await sheetPictures(bytes)
      const partsOf = (s: SheetText) => (s.fromRow <= 1 && wanted(s) ? placed.get(s.name) ?? [] : [])
      const inCells = new Map<string, Picture>()
      for (const s of sheets.filter(wanted)) {
        for (const p of s.pictures) {
          // Over the size limit: sent empty, so it is counted as not read.
          if (!inCells.has(p.key)) inCells.set(p.key, { key: p.key, bytes: p.bytes.length <= MAX_PICTURE_BYTES ? p.bytes : new Uint8Array() })
        }
      }
      const read = await picturesText([
        ...await zipPictures(bytes, [...new Set(sheets.flatMap(partsOf))]),
        ...inCells.values(),
      ])
      const body = sheets.map(s => {
        const total = `${s.rowCount}${s.more ? '+' : ''}`
        const span = s.toRow ? `rows ${s.fromRow}-${s.toRow} of ${total}` : `no rows in range (${total} rows)`
        const next = s.more ? `\n(more rows follow: call again with startRow ${s.toRow + 1})` : ''
        const pictures = partsOf(s).map(part => read.text.get(part)).filter(l => l?.length)
          .map(lines => `\n${pictureBlock(lines!)}`).join('')
        // One block per picture, naming every cell of this sheet it is in.
        const cellsOf = new Map<string, string[]>()
        if (wanted(s)) for (const p of s.pictures) cellsOf.set(p.key, [...cellsOf.get(p.key) ?? [], p.cell])
        const cellPictures = [...cellsOf].map(([key, cells]) => {
          const lines = read.text.get(key)
          return lines?.length ? `\n${pictureBlock(lines, `picture in ${cells.length > 1 ? 'cells' : 'cell'} ${cells.join(', ')}`)}` : ''
        }).join('')
        return `── Sheet "${s.name}"${s.hidden ? ' (hidden)' : ''}, ${span} ──\n${s.text}${pictures}${cellPictures}${next}`
      }).join('\n\n')
      return withNotes(body, read.notes)
    }
    case 'md':
      return decodeText(bytes)
    case 'eml': {
      const m = emlText(bytes)
      const head = [
        `Subject: ${m.subject}`, `From: ${m.from}`, m.to && `To: ${m.to}`, m.cc && `Cc: ${m.cc}`, m.date && `Date: ${m.date}`,
        m.attachments.length ? `Attachments: ${m.attachments.map(a => `${a.filename} (${kb(a.size)})`).join(', ')}` : '',
      ].filter(Boolean).join('\n')
      // 'auto': the pictures only when the message has no text of its own.
      const pictures = mode === 'images' || (mode === 'auto' && !m.body) ? emlPictures(bytes) : []
      const read = await picturesText(pictures.map((p, i) => ({ key: String(i), bytes: p.bytes })))
      const blocks = pictures.map((_, i) => read.text.get(String(i))).map((lines, i) =>
        lines?.length ? pictureBlock(lines, `image "${pictures[i].name}"`) : '').filter(Boolean)
      return withNotes([`${head}\n\n${m.body}`, ...blocks].join('\n\n'), read.notes)
    }
    default:
      throw new Error(`cannot read this file as a document: ${basename(path)}`)
  }
}

async function docInfo(args: Record<string, unknown>): Promise<string> {
  const { path, bytes, format } = await readDocument(String(args.file ?? ''))
  const head = `${basename(path)} — ${kb(bytes.length)}`
  switch (format) {
    case 'pdf': {
      const info = await pdfInfo({ file: String(args.file) })
      // A scanned page has no text layer; say which, so the reader knows OCR is involved.
      const sections = await pdfPageTexts(bytes)
      const bare = sections.filter(s => !s.text).map(s => s.page)
      if (bare.length === 0) return info
      const list = bare.length > 30 ? bare.slice(0, 30).join(', ') + ', …' : bare.join(', ')
      return `${info}\nPages without a text layer (scanned): ${bare.length} — ${list}\ndoc_get_text reads them by OCR.`
    }
    case 'hwp':
      return `${head}\nFormat: HWP/HWPX (Hancom). doc_get_text reads its text; doc_to_pdf converts it.`
    case 'docx': {
      const doc = await docxText(bytes)
      const words = doc.text.split(/\s+/).filter(Boolean).length
      return `${head}\nFormat: Word (.docx)\nPages: ${doc.pages ?? 'not recorded in the file'}\nWords: ${words}`
    }
    case 'pptx': {
      const slides = await pptxText(bytes)
      const hidden = slides.filter(s => s.hidden).map(s => s.number)
      return `${head}\nFormat: PowerPoint (.pptx)\nSlides: ${slides.length}`
        + (hidden.length ? `\nHidden slides: ${hidden.join(', ')}` : '')
        + `\nSlides with speaker notes: ${slides.filter(s => s.notes).length}`
    }
    case 'sheet': {
      // Every row is read to count them; the text itself is not kept.
      const sheets = await sheetText(bytes, basename(path), { maxRows: Number.MAX_SAFE_INTEGER - 2 })
      return `${head}\nFormat: spreadsheet\nSheets:\n`
        + sheets.map((s, i) => `  ${i + 1}. "${s.name}" — ${s.rowCount} rows`).join('\n')
    }
    case 'md': {
      const text = decodeText(bytes)
      const headings = text.split('\n').filter(l => /^#{1,3}\s/.test(l)).slice(0, 30)
      return `${head}\nFormat: Markdown\nLines: ${text.split('\n').length}`
        + (headings.length ? `\nHeadings:\n${headings.map(h => '  ' + h).join('\n')}` : '')
    }
    case 'eml': {
      const m = emlText(bytes)
      return `${head}\nFormat: e-mail (.eml)\nSubject: ${m.subject}\nFrom: ${m.from}\nDate: ${m.date}\n`
        + `Attachments: ${m.attachments.length ? m.attachments.map(a => a.filename).join(', ') : 'none'}`
    }
    case 'image':
      return `${head}\nFormat: picture. doc_get_text reads its text by OCR; doc_to_pdf turns it into a PDF.`
    default:
      return `${head}\nFormat: not recognised`
  }
}

async function docToPdf(args: Record<string, unknown>): Promise<string> {
  const { path, format } = await readDocument(String(args.file ?? ''))
  if (format === 'pdf') throw new Error('already a PDF')
  if (format === 'unknown' || extname(path).toLowerCase() === '.zip') throw new Error(`cannot convert this file: ${basename(path)}`)
  const requested = args.output ? String(args.output) : join(dirname(path), pdfNameFor(path))
  const output = await resolveOutputPath(requested, args.overwrite === true)
  const result = await convertToPdf(path, output, '--topdf')
  return `Converted ${basename(path)} -> ${result.outputPath} (${kb(result.bytes)}, selectable text)`
}

// Every tool that writes gets the same opt-in to replace an existing file.
for (const tool of tools) {
  const props = tool.inputSchema.properties as Record<string, unknown>
  if ('output' in props || 'outputDir' in props) {
    props.overwrite = {
      type: 'boolean',
      description: 'Replace the output if it already exists. Default false: an existing file is never overwritten.',
    }
  }
}

type ToolHandler = (args: Record<string, unknown>) => Promise<string>

const handlers = {
  pdf_info: pdfInfo,
  pdf_get_text: pdfGetText,
  pdf_search: pdfSearch,
  pdf_add_watermark: pdfAddWatermark,
  pdf_add_stamp: pdfAddStamp,
  pdf_add_text_overlay: pdfAddTextOverlay,
  pdf_split: pdfSplit,
  pdf_merge: pdfMerge,
  pdf_delete_pages: pdfDeletePages,
  pdf_reorder_pages: pdfReorderPages,
  pdf_insert_blank: pdfInsertBlank,
  hwp_to_pdf: hwpToPdf,
  doc_get_text: docGetText,
  doc_info: docInfo,
  doc_to_pdf: docToPdf,
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const fn = handlers[name as keyof typeof handlers] as ToolHandler | undefined
  if (!fn) throw new Error(`Unknown tool: ${name}`)
  return fn(args)
}
