# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev          # Compile Electron main (tsc) + start Vite dev server + launch Electron
npm run dev:vite     # Vite only (web browser, no Electron)
npm test             # Vitest in watch mode
npm run test:run     # Vitest single run (CI)
npx vitest run src/path/to/file.test.tsx   # Run a single test file
npm run build        # Production build (tsc + vite build)
npm run build:exe    # Build both Windows artifacts (portable first, then NSIS installer
                     # — the NSIS afterPack hook records the portable's hash in viewer-template.json)
npm run lint         # ESLint
```

`predev` automatically compiles `electron/` before `dev` runs — no need to call `electron:compile` manually in development.

## Architecture

### Dual-process Electron app

```
electron/main.ts      ← Node/Electron main process (BrowserWindow, IPC, embedded-PDF extraction)
electron/preload.ts   ← Context bridge (exposes IPC to renderer)
src/                  ← Renderer process (React app served by Vite on :5173)
```

The renderer never uses Node APIs directly. All IPC calls go through `window.electronAPI`:

| API | Description |
|---|---|
| `onOpenFile(cb)` | File path from OS open-file event, CLI arg, or `.pdf` file-association entry point |
| `onOpenEmbeddedDocument(cb)` | The document (bytes + file name) a viewer-exe carries (portable build only) |
| `readFile(path)` | Read a local file via main process (avoids CORS on `http://localhost`) — at most 500 MB |
| `statFile(path)` | Size of a document, validated like `readFile`; decides whole read vs range loading |
| `readFileRange(path, offset, length)` | One byte range of a large PDF (see "Large documents") |
| `exportExe(data, name)` | Save the document embedded into a copy of the portable exe |
| `updateState()` / `setAutoUpdate(on)` / `installUpdate()` / `onUpdateReady(cb)` | Automatic updates (see "Automatic updates") |

### Rendering pipeline

```
PDF bytes   → pdfjs-dist (Worker)  → HTMLCanvasElement → Konva Stage (KonvaImage)
HWP/HWPX    → @rhwp/core (WASM)    → HTMLCanvasElement → Konva Stage (KonvaImage)
image bytes → browser decoder      → HTMLCanvasElement → Konva Stage (KonvaImage)
EML bytes   → emlParser            → sanitized HTML    → EmailView (NOT this pipeline)
DOCX bytes  → docx-preview         → sanitized HTML    → DocxView  (NOT this pipeline)
PPTX bytes  → pptx-renderer        → slide DOM         → PptxView  (NOT this pipeline)
XLSX/XLS/ODS/CSV → hucre           → generated table   → SheetView (NOT this pipeline)
```

Everything except mail, Markdown and Office becomes a `ViewerDoc`, so zoom /
rotate / fit / annotations / print / OCR / every export work through one set of
paths. The others are the deliberate exception: they reflow and have no page
geometry (see "Email (.eml)" and "Word and spreadsheets").

Key points:
- **pdfjs worker** is built in `src/services/pdfjsWorker.ts` — a blob URL wrapper that polyfills `Uint8Array.prototype.toHex` and `Map.prototype.getOrInsertComputed` before importing the real worker (both are absent in the Electron Chromium version but required by pdfjs 5.x). That module imports no pdfjs itself, so it stays off the startup path; `usePdfDocument` pulls it in with pdfjs on first document open.
- `usePdfPage` renders each page once and stores the result in a **module-level cache** (`services/pageRender.ts` — a service, because print, OCR and the exporters use it too). View-mode switches (single ↔ spread ↔ grid ↔ fullscreen) do not re-render pages. The cache is **bounded**: see "Page memory is bounded".
- `PdfPage` passes `pageData.canvas` directly to `<KonvaImage>` — no `toDataURL` / `new Image()` round-trip.

### HWP / HWPX viewing

WZ Reader can open Korean `.hwp` (OLE2 binary) and `.hwpx` (zip-based XML) documents alongside PDF files. The full viewer pipeline (page panel, zoom, spread/grid/fullscreen, annotations, OCR, print) works unchanged.

**Detection** — `src/utils/detectDocType.ts` reads magic bytes first (OLE2 `D0 CF 11 E0` → hwp; `%PDF` → pdf); file extension is a fallback only. This ensures a `.pdf`-named HWP file is still routed correctly.

**Engine** — `src/services/hwpEngine.ts` is a lazy-loaded WASM boundary around `@rhwp/core`. `loadHwp(bytes: Uint8Array) → HwpDocument` is the sole public function. The WASM binary (`rhwp_bg.wasm`) is:
- **Production/build:** copied to `public/hwp/` by `npm run setup:hwp` (script is prepended to `build` and `build:exe`; `public/hwp/` is gitignored — run `npm run setup:hwp` before building).
- **Dev:** loaded directly from `node_modules/@rhwp/core/`.

**Adapter** — `src/services/hwpDocAdapter.ts` wraps `HwpDocument` as a pdfjs-shaped `ViewerDoc` interface (`src/types/viewerDoc.ts`). `renderPageToCanvas` auto-sizes the canvas to match HWP page dimensions and paints text, shapes **and embedded pictures** (logos, header bands) — all at the correct position.

**Two things the adapter must get right about embedded pictures:**

1. **Do NOT composite images from `getPageLayerTree` on top of the render.** rhwp already draws each image; a second draw lands at a slightly different position/scale and shows as a **misplaced gray "blob"**, most visible at the app's HiDPI `renderScale` (3× on dpr-2 displays) where the header band balloons over the body text. (`getPageOverlayImages` returning empty `behind`/`front` arrays is a red herring — it does not mean pictures are unpainted.)

2. **rhwp decodes pictures ASYNCHRONOUSLY, per page.** A page's first render(s) within ~200 ms of first touching that page paint the text but **omit the picture** — verified by pixel-sampling in Electron: 5 back-to-back renders all miss the logo, yet a render 200 ms later includes it (time-based, not render-count-based; and per-page, so warming page 1 does not warm page 3). This is why "the logo doesn't show" and why it looked non-deterministic (a browser tab that had already rendered other HWPs had a warm decoder; a cold Electron launch does not). `ensureImagePainted` fixes it: after the initial render, if the page has an image (from `getPageLayerTree`, cached per page) whose bbox region isn't painted yet, it re-renders in place every 80 ms until it appears (cap ~1.5 s), keeping rhwp's own single correct draw. Cost is only paid on the first cold render of each image-bearing page.

Note: HWP pages are 0-based internally; the adapter converts to the app's 1-based page numbers.

**Integration** — `usePdfDocument` detects the file type and returns `{ pdfDoc: ViewerDoc | null, kind: 'pdf'|'hwp'|'image'|'eml', email, ... }`. Downstream code consumes `ViewerDoc` and is unaware of the source format; `pdfDoc` is null only for `eml`.

**Text / search** — HWP pages carry their own text (`getPageText`): the
selectable layer (`OcrTextLayer` with those runs), find, and read-aloud need no
OCR; only a page that is just a picture falls back to it. Find numbers the runs
exactly as the layer draws them, so neither may filter. A line may break inside
a word (57 times in 20 pages of one report), so the adapter marks a run that
`goesOn` from the one before (same paragraph and cell, next `charStart`) and
`useSearch` joins those. The runs are read on the main thread, so the search
yields every 25 ms. The adapter gives `pageSizeHint` (the page's real size):
with the US Letter guess, pages drawn above a match grew after the view had
scrolled to it and pushed it 496 px off.

**Export → PDF** — `exportHwpToPdf` in `src/services/pdfExporter.ts` composites the rendered page canvases (plus any annotation overlays) into a fresh PDF via pdf-lib, and doubles as an HWP→PDF converter.

It also writes a **selectable text layer**: the page picture alone would be an
image-only PDF (looks right, nothing copyable or searchable), so each run from
`getPageTextLayout` is drawn invisibly (`opacity: 0`) over the pixels it belongs
to — the technique OCR layers use. Two details matter:
- Run size comes from the **measured run width**, not its height: the text is
  invisible so vertical distortion never shows, while matching the width keeps
  selection highlights aligned with the glyphs.
- **Characters Noto lacks go into a font that only names them**
  (`glyphlessFont.ts`: Type 3, empty glyphs, a ToUnicode map). They do not fail
  with Noto, they become its glyph 0 and copy as U+0000: ❍, ∙ and Hancom's
  private-use circled digits did so in 7 of 20 real documents.
- Noto Sans KR is embedded **subsetted**, and a run that cannot be encoded
  is skipped rather than failing the whole export. Subsetting goes through
  **`fontkit` v2**, not `@pdf-lib/fontkit` — see "Korean text in saved PDFs".

Verify a change here by reading the exported file back with pdfjs and calling
`getTextContent()` — that is the same call a reader uses for select/copy/search.

**Other exports** — HTML viewer and Images ZIP work for HWP (and images) too.
Both go through `ViewerDoc`, so nothing is format-specific; the HTML exporter
converts to PDF first because the page it generates hands its bytes to the
browser's PDF viewer.

**Editing scope** — Existing annotation overlays (stamps, signatures, watermarks, pen, rectangle) work on HWP pages. There is no native HWP content editing. Office formats (DOC, PPT, XLS) are out of scope.

Page add / delete / reorder are **PDF only** (they rewrite the file with
pdf-lib). For HWP and images the page panel stays read-only even in editor
mode and says so (`readOnlyNote`), and `usePageOperations` refuses with the same
sentence — handing HWPX bytes to pdf-lib used to fail with "Failed to parse PDF
document … No PDF header found". The edit switch itself stays, because the
overlays above do work and are saved into the exported PDF.

**Bundle impact** — `@rhwp/core` is kept in a lazy chunk (`hwpEngine-*.js`) and never included in the entry bundle; it is only fetched when a HWP/HWPX file is opened.

**Engine version** — `@rhwp/core` is pinned to an **exact** version (no caret) so
an engine change is always a deliberate, tested step. Upgrading is cheap because
rhwp itself is never patched (see "Never patch a dependency in place"): 0.7.17 →
0.8.2 needed no code change. When bumping, compare the two `rhwp.d.ts` surfaces
for removals, then run the same document through both and check page count, ink
coverage and `getPageTextLayout` output — 0.8.2 kept text layout identical but
did shift pagination.

**0.8.6 was tried and rejected (v1.19.0).** Across seven real Korean RFP/business
documents page counts matched and four were character-identical, but one lost
a whole table row: the requirements summary table on page 17 of a 122-page RFP
dropped `제약사항(COR, Constraint Requirement) 11` (33 characters, gone from the
document, not moved). The other differences were text crossing a page break.
Losing content is disqualifying, so the pin stayed on 0.8.2. Re-run that
comparison — whole-document character multiset, not just per-page equality,
since pagination shifts make every page after a break look different — before
trying a later version.

**0.8.7 was tried and rejected too (Oct 2026).** No API we use was removed
(+120 functions), but across twelve real RFPs, plans and forms, four lost text:
2,461 characters of a 231-page RFP, and in a KICOX RFP the heading
`○ 기술평가항목 및 배점한도`, a whole table row (`사회적기업 / 고용노동부장관 /
사회적기업인증서`) and list numbers `1)`, `2)`. Eight were identical or only
re-paginated. The script that did it compares 0.8.2 and a candidate installed
outside the project, in plain Node: load each `rhwp.js` with `initSync`, join
`getPageTextLayout` runs per document, and diff the character multisets.

**0.9.3 was taken (Dec 2026)**, after the same comparison over 319 documents.
0.8.2 put a second inline table of a paragraph beside the first instead of on
its own line (`ls[1]` in the file), off the paper; fixed upstream in 0.8.7. Text
off the paper: 31 documents before, 1 after. Page counts matching Hancom's own
PDFs: 135 → 137 of 139. HWP → HWPX no longer drops heading numbers and bullets.
Runs that look lost in the multiset diff are numbers the engine now reports
apart, or duplicates 0.8.2 emitted, so check a loss against the drawing (SVG)
before calling it one. Two things the adapter does for it:
- `getPageTextLayout` leaves a blank in `text` where a generated number is drawn
  (`그림 1`, a footnote's number) and gives the number as **`displayText`**.
- Footnote marks in the body are only in the layer tree (`footnoteMarker`);
  `withNotes` puts them back at their place in the line.
The page tree is read with `getPageLayerTreeWithProfile(i, 'screen', true, true)`,
without picture and font bytes: 3-4x faster, once per page. The cost: the wasm
is 30 MB (7 before), the first page of a document comes ~0.3 s later and memory
is ~60 MB up. Its fonts' licences ship in `dist/hwp/notices/` (`setup:hwp`).

**Dependency round, Dec 2026.** Everything was brought to its latest release
except TypeScript (below) and rhwp (taken later, above). Majors
taken: Electron 45 (Chromium 156), pkijs 4 + asn1js 4, fontkit 3, hucre 1.4,
pptx-renderer 1.4, jest-dom 8; pdfjs went to 6.5 and onnxruntime to 1.31.
Checked in the packaged build over CDP with made-up files: a PDF with text
layer and F5 fullscreen, xlsx, pptx with notes, docx, HWPX, OCR of a picture,
a 20,000-heading Markdown file (1.8 s to the page). Two things to repeat next
time: the four `ort-wasm-simd-threaded*` files in `public/ocr/wasm/` must be
copied again from `node_modules/onnxruntime-web/dist/` (they are gitignored
and must match the installed version; `ORT_VERSION` in `ocrEngine.ts` too,
and the `ocr-assets-vN` cache key in `pages.yml` and `release.yml` bumped, or
CI keeps shipping the old runtime's wasm — missed at first this round, so one
Pages deploy went out with 1.29's wasm under 1.31's code),
and DOMPurify 3.5 (security fixes, the 3.4 line has ended) is 4x slower in
jsdom, so the repeated-headings test counts `Set.has` lookups (75,029 against
12.5 million when it rescans) and no longer seconds. The suite also runs with
eight workers and a 15 s limit (`vite.config.ts`): one worker per core made
tests that take 0.3 s alone miss the 5 s default, a different few each run.

**TypeScript stays on 6.0** while typescript-eslint's peer range ends below
6.1 (8.75.0, checked Dec 2026: `>=4.8.4 <6.1.0`); 7.0 is the rewritten compiler.

**Korean fonts** — rhwp resolves each HWP font through a CSS fallback chain, e.g.
for 바탕: `"바탕", Batang, 바탕, Nanum Myeongjo, …, Noto Serif KR, …, serif`. On
Korean Windows the first entries are installed system fonts and win, so nothing
of ours is used. Elsewhere every named family misses and the browser drops to
generic serif/sans, changing glyph shapes and metrics.

We therefore ship the **open end of that chain only** — Noto Sans KR + Noto Serif
KR (SIL OFL; `public/fonts/OFL.txt` is the Source Han text that covers both, Noto
CJK being Source Han renamed). The fonts HWP documents actually name —
함초롬바탕/함초롬돋움 (Hancom), 맑은 고딕 / 바탕 / 돋움 (Windows) — are proprietary
and **must not be bundled**: Hancom's licence forbids commercial redistribution
and names using their bundled fonts from another program as a violation, and the
Windows faces may not be redistributed standalone or inside an application.

Two traps, both handled in `src/services/hwpFonts.ts`:
1. **Canvas never starts `@font-face` downloads.** Declaring the face in CSS is
   not enough — it must be loaded through the CSS Font Loading API *before*
   anything is drawn, or the first render silently uses the fallback.
2. Loading unconditionally would waste ~12 MB on the machines that need it least,
   so it first checks whether a Korean face already resolves and no-ops if so
   (measured on Korean Windows: 21 ms, zero bytes fetched).

### Images (jpg / png / bmp / gif / webp / tiff / heic) — collections of pictures

An image is page-like in the way mail is not — fixed geometry, no reflow — so
pictures go through the page pipeline as a ViewerDoc instead of a separate
viewer: zoom, rotation, the page list, two-page/grid/fullscreen, annotations,
OCR, read-aloud (after OCR), print and every export work unchanged, with the
same shortcuts as a PDF. What is new since 1.25 is that the document is a
**collection**:

- **One picture opened from disk brings its folder** (`collectionForImage`):
  every picture beside it, in Explorer's natural order, opened at itself
  (`startPage`; App **jumps** there once the fit zoom has settled — a smooth
  scroll mounted every page on the way and each began reading its file). The folder
  comes from `list-folder-images` (main), which takes only the folder of a
  picture `read-file` would accept, returns names and sizes only (each file is
  still read through `read-file`), caps at 2,000 around the opened one, and
  treats siblings of an OS-provided UNC path as OS-provided. The opened file's
  path is recorded by App in `services/documentPaths.ts` (kept apart so the
  startup bundle pays nothing).
- **Several pictures picked or dropped together** become one collection
  (`handleUploadMany`); a **ZIP of pictures** (what "save images" writes)
  opens as its pictures, inflated lazily (`detectDocType` returns `image` for a
  `.zip` that is not Office/HWPX).
- **The collection is a manifest File** (`IMAGE_SET_MIME`): an ordered list of
  entries naming sources in a registry (`services/imageSet.ts`). Page edits
  (delete, reorder, insert blank, "add images" — `services/imageSetOps.ts`)
  produce a new manifest and go through `setFile`, exactly as a PDF page edit
  replaces its bytes, so undo/redo and annotation remapping work unchanged.
- **Nothing is read up front but the folder listing.** A collection
  is built from names; only TIFFs are read, to count their pages. A page reads
  its file's header (`services/imageInfo.ts`: PNG/JPEG incl. EXIF
  orientation/GIF/BMP/WebP/TIFF) when it is first asked for (`getPage`), and
  until then `pageSizeHint` guesses the opened picture's size, which
  `utils/pagePlaceholder.ts` uses for unmounted and still-loading pages. A file
  that turns out not to be a picture is a grey page saying so, not a gap.
  Measured on 52 camera JPEGs (8 MB each) on an SMB share, opening the 40th:
  **20 s → 1.2-1.8 s** to its page on screen. Before, every header was read
  first (2.3 s cold), then the smooth scroll to it started 40 whole-file reads
  ahead of it.
- **Reads** (`services/imageSources.ts`) go through one queue, **newest
  first**, three at a time, so the page on screen is served before pages
  scrolled past; and whole files stay in a 192 MB LRU, so a zoom re-render or
  a thumbnail does not read the same 8 MB again.
- A picture is decoded when its page is drawn, at the size it is drawn when
  that is much smaller, and dropped once painted. The resize box is in the
  EXIF-turned size: checked in the app's Chromium (orientation 6, 4032x3024),
  the resized decode matched a full decode drawn small.
- **Page size**: pixels, but the longest side capped at `PAGE_MAX` (1600 pt),
  or a 9000-px photo was eleven times the screenshot beside it and a 9000-pt
  PDF page. The raster is capped too (`clampRaster`: 16,384 px a side, 64 M px):
  Chromium refuses larger canvases and a 48 MP photo at 300 % came out blank.
  `pageRender` therefore reports the raster's **actual** `renderScale`
  (OCR, region copy, text edits, print and export map pixels with it) and
  decides reuse on `requestedScale`.
- **TIFF** via `utif2` (pinned, MIT; pako comes with JSZip already), lazy chunk.
  A multi-page TIFF is one entry per page; CCITT fax pages work.
  **Nothing reads a TIFF whole to count or size it** (`services/tiffDir.ts`):
  the directory chain is followed with `ImageSource.range` reads, two per
  single-page file. Until 1.29.5 `entriesFor` read every TIFF in the folder
  whole for its page count, and `infoOf` did too whenever the first directory
  was past the first 256 KB — orthophotos put it at the very end. A folder of
  27 aerial images (339 MB each, 9684 x 11652 uncompressed RGB, one row per
  strip) read 9 GB and took **52 s** to the first picture (installed 1.29.4,
  over CDP); now ~3 s, most of it reading the opened file.
  **Pages are decoded at the size drawn** (`services/tiffImage.ts`).
  Uncompressed 8-bit interleaved strips are sampled straight from the file
  (up to 4 x 4 samples a pixel: a box filter to 4x, a supersample beyond;
  mean difference 1.2 of 255 from a full box filter on the orthophoto), and a
  rendering of ≤ 640 rows that needs under a quarter of the bytes reads only
  its rows (clustered, one range a row) — a thumbnail of the orthophoto reads
  37 MB of 339. Anything else goes through UTIF, then the same sampler, never
  a canvas the size of the picture (that was 451 MB of RGBA plus a 451 MB
  canvas). The last whole file is held (512 MB budget), so a zoom does not read
  it again; moving to the next 339 MB photo is ~1.5 s, the read itself.
- **HEIC/HEIF** (phone photos) via **libheif-js 1.23.7** (LGPL-3.0, libheif +
  libde265 compiled to wasm; pinned exact), chosen over the MIT wrappers, which
  have not been updated since 2022-23 and carry the same LGPL decoder inside.
  Chromium has no HEIC decoder. `services/heicDecode.ts` is the libheif part,
  run only inside `heicWorker.ts` (one worker for all pages, ended after a
  minute idle — the wasm heap only grows); `heicImage.ts` drives it and holds
  the last two decoded pictures for zooms. The size comes from libheif, not the
  header (`imageInfo` returns null for HEIC): a photo is a grid of tiles turned
  by an `irot` property stored beside them, and libheif applies `irot`/`imir`.
  Brands decide HEIC (`isHeic`): an MP4 has the same `ftyp` box and AVIF the
  same generic `mif1`, so AVIF stays Chromium's. There is **no decode on the
  page**: a fallback made the bundler emit the 2 MB library twice. The worker
  chunk is `asarUnpack`ed and libheif's licence ships in
  `resources/licenses/` — the LGPL asks that a user can swap the library, and
  asar integrity would refuse a changed archive. Measured in the packaged app
  on made-up files: a 4032 x 3024 photo on screen 1.1 s after launch; Node
  decodes it in ~0.25 s. Test pictures are generated, not photographed:
  ffmpeg's `testsrc2` through libx265, wrapped in a HEIF container by a small
  script (`__fixtures__/testsrc-64x48*.heic`, one with `irot`).
- **Right-click on a picture** (page or page list; `PictureMenu`): information,
  resize, crop and rotate, save this picture. Only information in embed mode,
  nothing in private mode. The code is `components/picture/` +
  `services/imageEditRuntime.ts` (lazy); the arithmetic is `imageEdit.ts`, no
  canvas in it, with `mapPoint` as the one mapping both the drawing
  (`editMatrix`) and the marks (`remapForEdit`) come from.
  - **Resize writes a new file** and leaves the document alone. Its dialog is
    laid out like Windows Photos' at the reader's request: unit, linked width
    and height, file type, quality, current/new. The new size is measured (the
    picture is really encoded, 250 ms after the last change), and those bytes
    are what is saved.
  - **Crop/turn/mirror changes the document**: a new in-memory source
    (`edited: true`, named `<name>_edited.<ext>`) replaces the entry in a new
    manifest, so undo, print and the PDF save need nothing new. The file on
    disk is never written over unless the reader picks it in the save dialog.
    HEIC becomes JPEG (PNG with transparency), TIFF/BMP/GIF become PNG:
    Chromium writes no others. When edited pictures are all that changed
    (`utils/editedPages.ts`), Ctrl+S and the unsaved prompt save the picture,
    not a PDF of the folder.
  - An edit or an undo reopens the collection on the page in view
    (`stayOnPage`), not on the picture the folder was opened at.
  - **EXIF** (`services/exif.ts`) is read for the information dialog and carried
    into the JPEG written, since a canvas drops it. The block is rebuilt from a
    list of tags, not copied: the old one holds a thumbnail of the uncropped
    picture, maker notes and an orientation already applied to the pixels.
    Location is kept.
  - Over 200 megapixels it refuses, rather than shrinking silently.
- **Transparency**: the raster stays transparent. On screen a checkerboard sits
  behind pictures that may have alpha (anything but JPEG); thumbnails, print and
  OCR composite onto white (JPEG and the recognizer read empty pixels as black);
  the PDF exporter embeds PNG (with SMask) instead of JPEG for them.
- **Animated GIF / WebP** play on screen (`usePageAnimation`, frames from
  WebCodecs `ImageDecoder` into a canvas that replaces the raster while the page
  is mounted; idles while hidden). Print, export, thumbnails and OCR use the
  first frame.
- **Save as PDF**: one PDF for the collection, named after it (the folder). A
  JPEG (EXIF orientation 1) or PNG goes in **as the file it is** — no second
  JPEG pass — with marks as a transparent layer on top; others are drawn from
  the raster. Verified in a packaged build: 9 pictures → 9 pages, 1 DCTDecode,
  3 SMasks, 880 KB including a 9000×6000 PNG. "Save original" saves the
  picture in view; the EXE carries one picture as itself and a collection as
  its PDF. "Save selection" works for every page kind (`exportHwpToPdf`'s
  `pageNums`).

Decoding uses `createImageBitmap` (Promise-based, so it resolves even when the
window isn't painting), falling back to `<img>` only on engines without it.

### Email (.eml)

The one format that does NOT become a `ViewerDoc`: a message is reflowing HTML
with no page geometry, so rendering it to a canvas would cost text fidelity and
selection for nothing. `usePdfDocument` returns a parsed message and `App`
renders `components/email/EmailView.tsx`.

**Parsing** (`src/services/emlParser.ts`) works from a *binary string* (one char
per byte) rather than decoding the file as text up front — attachments are
arbitrary bytes and would not survive that. Text is decoded per part using that
part's own charset, which is what makes real Korean mail work: EUC-KR bodies,
RFC 2047 encoded-word subjects (including the split-across-lines form) and RFC
2231 percent-encoded filenames all round-trip. `cid:` images are inlined as
`data:` URLs so a normal message renders without fetching anything.

**Safety** (`src/services/emailHtml.ts`) — bodies are attacker-controlled.
The remote-image gate is deny-by-default over **every** loading attribute
(`src`, `poster`, `href`, `xlink:href`) on `img, video, audio, source, track,
image, feImage`, plus inline `style` containing `url(`; it used to gate `<img
src>` alone. "Remote" is decided by the browser's URL parser — `http:evil/x`,
`http:/evil/x` and a tab in the scheme all fail a `//` prefix test yet load.
`data:` is deliberately absent from `ALLOWED_URI_REGEXP` (DOMPurify keeps it
for images by its own rule; on `<a href>` a `data:text/html` link is a page),
and `cid:` parts are inlined only when their MIME type is `image/*`, once per
part. `emailHtml.gate.test.ts` holds each bypass as a case.
DOMPurify does the sanitizing; on top of that we drop `<style>`/`<link>` so a
message cannot restyle the app around it, and **withhold remote images until the
reader asks** (loading one silently tells the sender the mail was opened). Links
get `target=_blank` + `rel=noopener`.

**Attachments** download through `utils/download.ts`, and a PDF/HWP/image
attachment can be opened straight into the viewer.

### What the reflowing formats share (mail, Markdown, Office)

Neither becomes a `ViewerDoc`, and the whole toolbar used to hang off
`hasPdf = !!pdfDoc` — so opening a `.md` or `.eml` silently hid print, zoom and
fullscreen along with the page controls that genuinely don't apply. `isFlowKind`
(`types/viewerDoc.ts`) is now the single predicate for "reflows instead of
paginating", and `ActionBar` takes a `flowDoc` prop beside `hasPdf`. Rotation,
spread/grid, OCR, page CRUD and annotation tools stay page-only; zoom, print and
fullscreen work for everything.

- **Zoom** scales the *type*, not a page. Both views set `fontSize` on their
  article from `BASE_FONT_PX * zoom` and size everything inside in `em` — a
  Tailwind `text-sm` is rem-based and would stubbornly stay put while the rest
  of the document grew. `App` resets zoom to 1 when the doc kind changes,
  because `useFitZoom` never runs for these and they would otherwise inherit
  whatever the last PDF was fitted to (often ~0.5 — microscopic).
- **Print** (`services/htmlPrint.ts`) prints the DOM rather than page images.
  This is the better output, not just the easier one: the browser already knows
  how to break text across sheets, and text printed as text stays vector-sharp
  and selectable in a "print to PDF". It reuses `usePrint`'s `#wz-print-root` /
  `data-wz-printing` mechanism and clones the element marked `FLOW_PRINT_ATTR`.
  Two things it must get right: the global `@page { margin: 0 }` (which exists
  so a rasterised page fills the sheet edge to edge) is overridden by a `<style>`
  injected for the duration of the print, since `@page` cannot be scoped by a
  selector; and **every wait on the way to the dialog has a deadline**, because
  `requestAnimationFrame` and `HTMLImageElement.decode()` are compositor-driven
  and never settle while the window is occluded — by that point the app shell is
  already hidden, so an unbounded await strands the user on a blank window.
- **Fullscreen** is `components/reader/ReaderFullscreen.tsx`, deliberately not
  shared with `FullscreenView`: that one advances through pages, this one
  scrolls one continuous document, so the keymap differs (PageDown/Space/arrows
  scroll by a screenful; `+`/`-`/`0` size the text). Everything that *isn't*
  about pages is reused as-is — `PresentationOverlay` and `PresentationHud` are
  page-agnostic, so pen/highlighter/arrow/laser/spotlight and the ESC two-step
  behave identically to a PDF presentation.

- **Find (`Ctrl+F`)** reuses the same `SearchBar`; only the engine differs
  (`hooks/useFlowSearch.ts`). It walks the marked element's text nodes and paints
  matches through the **CSS Custom Highlight API** — mail and Markdown bodies are
  attacker-controlled HTML that DOMPurify has already vetted, and the usual
  "wrap matches in `<mark>`" trick would mean rewriting that vetted DOM on every
  keystroke. Highlights come from `Range` objects instead, so the document is
  never touched (styled in `index.css` via `::highlight()`; without the API,
  Chromium <105, it still finds and scrolls, it just can't paint). Text is
  flattened with a `
` at every block boundary so a query cannot match across
  the gap between two paragraphs.

  This is also why **both views memoize their body element**. React re-runs the
  `dangerouslySetInnerHTML` assignment whenever the subtree re-renders, which
  replaces every node in it: any `Range` held over the content collapses, and —
  independently of search — the reader's own text selection vanishes on something
  as ordinary as a zoom click. `useMemo` on the element lets React bail out of
  the subtree entirely.

**Saving is the same menu as everywhere** (1.25.2): the file itself, a PDF, a
viewer exe. Markdown and mail → PDF go through `documentToPdf` in
`services/cliBridge.ts` — the converter `topdf` uses, Chromium's printToPDF of
the typeset text — so it stays text, never a rasterised page. The web build has
no printToPDF and opens the print dialog instead, as Office does. Markdown's
PDF and exe are made from the editor's text, unsaved edits included
(`MarkdownView` `textRef`).

### Markdown (.md)

The second format that stays off the `ViewerDoc` path, for the same reason as
mail: Markdown reflows. `usePdfDocument` decodes the bytes (UTF-8 with a *strict*
decoder, falling back to EUC-KR when it throws — Korean notes are still commonly
CP949) and `App` renders `components/markdown/MarkdownView.tsx`.

**Rendering** (`src/services/markdownDoc.ts`) — `renderMarkdown(source)` returns
`{ html, title, outline }` using `marked` (GFM) plus DOMPurify. YAML front matter
is stripped before parsing, and GFM task-list checkboxes are rewritten into
`li.wz-md-task` markers **before** sanitizing, since an `<input>` would not
survive it. Body typography lives in `.wz-md-body` (`src/index.css`).
Inline code breaks anywhere (`:not(pre) > code { overflow-wrap: anywhere }`) and
running text at long words: a path or URL in backticks has no space to break
at and used to run straight out of the page. Code blocks still scroll instead.

**Contents rail** — headings down to H3 become a sticky left rail (only when the
document has ≥3 of them; fewer just looks cluttered). The active section is
tracked from the scroll container's own `scrollTop` against heading offsets
measured **once per render**, so scrolling never forces a layout pass. Two things
this depends on:
- The scroll container is `position: relative`, which makes it the headings'
  `offsetParent` — otherwise `offsetTop` and `scrollTop` are in different
  coordinate spaces and the highlight drifts by the toolbar height.
- At the bottom of the file nothing can scroll further, so the trailing sections
  would never light up; that case explicitly selects the last heading.

**Editing** — the pencil switch (`appMode === 'editor'`) swaps the rendered page
for a monospace textarea holding the **raw** Markdown, tags and all. The buffer is
keyed to the source it came from (`{ base, text }`) so opening another file
reseeds it without an effect that would setState during render — the same pattern
the render result uses. Locking again re-renders from the edited text, so the
view and the source stay in step. Saving goes through the shared
`pickSaveTarget`/`saveBlobTo` helpers, and only reports success once the write
actually completed.

### Office: Word, PowerPoint, spreadsheets (.docx / .pptx / .xlsx .xlsm .xls .ods .csv)

Read-only views, kinds `docx`, `pptx` and `sheet`, on the same reflowing path as
Markdown (`isFlowKind`, `isOfficeKind`): zoom (buttons, field, Ctrl+wheel), fit
width, print, fullscreen, find and read-aloud work, and **Save as PDF** (below);
there is no edit switch (`ActionBar` `canEdit`, false for these and for mail).
Word and PowerPoint also get the page controls a PDF has (`ActionBar`
`pagedFlow`): single / two-page / all-pages layouts, the page counter and the
page list (`OfficePagePanel`). Each view fills `OfficeViewHandle`
(`components/office/officeView.ts`) — `fitWidth`, `goTo`, `pdfJob` — through
`handleRef`, and reports `{ count, current }` through `onPageInfo`; App routes
the toolbar to it. Zoom 1 is the view's own fit (a whole slide; a Word page at
100 % or the column's width), so the counter, fit and layouts behave as for a
PDF. A zoom or layout change keeps the reading position (scroll fraction),
not the pixel offset — otherwise "fit width" on slide 12 landed on slide 6.
`usePdfDocument` hands the
bytes over as `office: { kind, name, bytes }` and the views parse them, so
no library is anywhere near another format's path — each lives only in its
lazy `DocxView` / `PptxView` / `SheetView` chunk (entry chunk +1.2 KB for the
wiring). **This viewer is for people who do not have Office**: nothing may be
cut short with a "see the rest in Excel" — see the spreadsheet section.

Libraries were chosen on last release, maintenance and advisories (Oct 2026):
**docx-preview 0.4.1** (Apache-2.0) and **hucre 1.4.0** (MIT, zero deps). Not
SheetJS: the npm build (0.18.5) carries two unpatched HIGH advisories, fixes
ship only from its own CDN, and the free edition reads no styles. Not exceljs:
no release since 2023. hucre also reads legacy `.xls` (BIFF5/8 — values and
merges, no styles), which is why `.xls` is supported and `.doc`/`.ppt` are not.
**@aiden0z/pptx-renderer 1.4.0** (Apache-2.0) for PowerPoint, picked for the
visual regression suite it runs against PowerPoint's own output; it bundles
ECharts/zrender for charts and MPL-2.0 `mtx-decompressor` (see
THIRD_PARTY_NOTICES). Measured chunks: docx-preview 75 KB + DocxView 5 KB,
SheetView 10 KB plus its worker 190 KB (all of hucre's readers, which only
the worker loads), PptxView 1.11 MB (342 KB gzip,
~610 KB of it ECharts).

**Detection.** Office files are zips (`.xls` is OLE2, like `.hwp`).
`detectDocType` reads the zip's central directory at the tail for
`word/document.xml` / `ppt/presentation.xml` / `xl/workbook.xml`, after the
HWPX `mimetype` check; OLE2 goes to the sheet reader only when named `.xls`
and stays HWP otherwise.

**Checked against the real thing.** Three real Korean proposal decks (7, 25,
29 slides) were exported slide by slide with PowerPoint itself (COM
`Slide.Export`) and compared with ours: layout, tables, badges, images and
Korean text match; table cells occasionally wrap at a different word (font
metrics). Six real Word forms and six real spreadsheets (a quote with logo and
seal, a 215,897-row export, CP949 CSVs) were opened in the app. Driving Word
over COM for reference PDFs hung on a hidden dialog — kill the process it
started by PID if you try again.

**Word is sanitized three ways** (`services/docxDoc.ts`), because docx-preview
renders, it does not sanitize: it copies relationship targets into `<a href>`
(`javascript:` included), shows altChunks in `<iframe srcdoc>`, and builds its
stylesheet by string concatenation from values in the file.
1. `renderDocument` into detached nodes (not `renderAsync`, which attaches),
   with altChunks, comments and embedded fonts off.
2. The body goes through DOMPurify plus a deny-by-default loading gate: only
   `blob:` and `data:image` resources survive — all docx-preview makes itself.
3. The CSS is parsed into a **constructed `CSSStyleSheet`** (never adopted, so
   nothing applies or loads; `replaceSync` ignores `@import`) and rebuilt rule by
   rule: every selector must contain `.wz-docx`, each `url()` must be local after
   **resolving CSS escapes** (`\75 rl(` is `url(`). Escapes are not banned
   outright — docx-preview writes `content: "\9"` for list suffixes. jsdom does
   not parse `<style>` in a `createHTMLDocument` document, which is why this is
   a constructed sheet: it is the one parser both Chromium and the tests have.

**Word bullets are a private-use character.** A bulleted list stores
`U+F0B7` in the Symbol font; Chromium draws nothing for it, so every list came
out without bullets. `mapSymbolBullets` maps the Symbol/Wingdings code points to
the Unicode characters they stand for, in our wrapper (docx-preview untouched).

**Spreadsheets are a generated table** (`services/sheetDoc.ts`), built as an
escaped string — tens of thousands of cells through React would be the slow
part. Values come from `Sheet.rows` (dense, A1-origin), style from `cells`.
What it reproduces: column widths (see below) and row heights, fonts, fills,
theme/indexed colours, number formats (`formatValue`, plus our own Excel
"General" — JS prints 16 digits), merges over hidden rows/columns, hidden
sheets, hyperlinks (http/mailto only), formulas by their cached result.
Font names are reduced to letters/digits/space/dash and colours to hex before
they reach a style attribute, so a file cannot write its own CSS.
Things that had to be decided rather than drawn:
- **Borders are resolved per edge**, in a non-collapsing table: the heavier of
  the two cells' sides, else a gridline, drawn once by the left/upper cell.
  CSS's collapsing rules break a tie between a thin border and a gridline by
  position, which dropped thin left borders.
- **Text runs over empty neighbours** (`wz-spill`), as Excel draws a title in
  A1. That needs an **explicit table width** (sum of columns): with
  `width: max-content` the spilling text widened its own column instead.
- **Theme colours 0–3 are swapped** (`themeSlot`). theme1.xml lists dk1, lt1,
  dk2, lt2, but Excel numbers them lt1, dk1, lt2, dk2 — "Text 1" is
  `theme="1"`. hucre's `resolveThemeColor` indexes the list as written, so
  body text came out white on white (and "Background 1" fills black).
- **Column widths are in the default font's digits** (`services/sheetFit.ts`).
  A stored width counts the widest digit of the workbook's Normal font, measured
  on a canvas: 7 px in Calibri 11, 8 px in 맑은 고딕 11 (Korean Excel's
  default). The conversion is ECMA-376's (`colWidthPx`); an unsized column is
  eight digits plus 5 px, rounded up to 8 px (64 / 72). A flat `w*7+5` made
  Korean sheets' columns ~12 % narrower than Excel draws them, and numbers lost
  their last digits.
- **A number that does not fit is never cut** (`fitNumber`): General drops
  decimals, then goes scientific (`1.23E+08`); any other format, or a date,
  fills the cell with `#`, as Excel does. The full value is the cell's `title`,
  and `textAt` (find) still holds it. "Fits" is the measured width against the
  cell's width less 4 px — text wider than the content box runs into the right
  padding, which `overflow: hidden` still shows.
- **Column letters and row numbers are CSS** (`content: attr(data-l)`), so find,
  copy and read-aloud see only cells.
- **Pictures** (a logo, the red company seal on a quote) are drawn as an
  absolutely positioned `<img>` inside the cell they are anchored to
  (`td.wz-anchor`), so they land where the rows really are once laid out.
  `data:` URLs; SVG is not drawn.
- **Pictures placed in a cell** (Excel's "Place in Cell", WPS's
  `=DISPIMG("id",1)`; hucre 1.4 reads both into `workbook.cellImages`) are
  drawn inside their cell, fitted with `object-fit: contain` and laid over it
  so the row keeps its height; the cell's leftover `#VALUE!` or formula text
  is never shown, found or read aloud. `sheetCellPictures.test.ts` builds both
  kinds of file the way Excel and WPS write them. Which cell holds which
  picture is `services/cellPicture.ts`, shared with the MCP server's OCR.
- CSV is shown **as written** (`typeInference: false` — "007" stays "007"),
  decoded as UTF-8 with a strict decoder and CP949 as the fallback, which is
  what Korean Excel writes. Numeric-looking CSV text is right-aligned.
  **TSV** is the same reader with `delimiter: '\t'`, chosen by the `.tsv`
  name rather than detection (a tab file whose text holds commas could be read
  as CSV); **PSV** likewise with `'|'`, from the `.psv` name. The format is
  still `'csv'`, so everything downstream treats them alike. None has widths, so **each column is fitted to its content**
  (`fitColumnWidths`): at least Excel's default column, at most 60 digits
  (~480 px), only the four widest-looking values of a column measured — 394 ms
  for 215,897 x 38 cells, where measuring each would dominate opening.
- An encrypted workbook says so (`EncryptedWorkbookError`) rather than failing
  generically.

**Every row is shown — a big sheet is drawn a window at a time.** The first
version capped a sheet at 200k cells and said "only the first 5,263 rows; see
the rest in Excel" — meaningless in a viewer for people without Excel. Now:
- `loadWorkbook` reads the whole workbook. Measured on a 58 MB, 215,897 x 38
  export in an unthrottled Electron window: **7.4 s** to read (most of it
  inflating a 277 MB sheet part), 24 ms to lay out, 18 ms to draw 300 rows.
  hucre returns such a sheet without per-cell styles; values are all there.
- `layoutSheet` returns everything row-independent (`tableOpen`, `rowTop`
  prefix sums of declared heights) plus `rows(from, to)`. Over
  `WHOLE_SHEET_CELLS` (60k) `SheetView` draws 100-row blocks around what is on
  screen, with spacer rows standing in for the rest, and re-draws when scrolling
  crosses a block. Position is measured from the page, so it holds at any zoom
  and in fullscreen: the scale is the tallest spacer's rendered height against
  its declared one (`sheetScale`). It used to be the `thead` against its
  declared 22 px — which renders 22.4, and that 1.8 % put a view 8 M px down
  143,000 px short: on the 1.3 M-row PSV the End key rested in an empty
  spacer. The header row is used only when no spacer is ≥ 2,000 px.
  Every drawn block is followed by one more `update()` (a rAF), since drawing
  moves the spacers under a view whose `scrollTop` stays put and no scroll
  event says so.
- **Past ~400,000 rows the spacers are shrunk** (`services/sheetWindow.ts`).
  Chromium caps an element's height at 33,554,432 px, so a 2,100,000-row CSV
  (42 M px at 20 px a row) stopped at row ~1,677,000 and the rest could not be
  scrolled to — and CSV is what a sheet is saved as exactly when it is past
  Excel's 1,048,576 rows. Over `MAX_SHEET_PX` (8 M layout px, under the cap
  at 3x zoom) both spacers are divided by k = total / 8 M while drawn rows
  keep their real height, so a wheel notch still moves five rows. A row's
  place then depends on which block is drawn, so when scrolling through rows
  moves the block, `SheetView` moves the view by the same amount before paint
  (`pageY` of the row that was at the top); a jump into a spacer (scrollbar
  drag, Home/End) lands on its share of the sheet and is only moved if the new
  block would not cover the view — writing `scrollTop` cuts a smooth scroll
  short. At the very bottom the view stays at the bottom. Checked in the
  preview on 2,100,000 rows: end shows row 2,100,000 (also at 300 %), the
  middle row ~1,050,000, 100 px steps move exactly 5 rows across block
  changes up and down, find reveals row 2,099,990; a 100,000-row sheet is
  unchanged (k = 1).
- A merge cut by the top or left of a window is **carried**: its anchor is
  re-emitted in the top-left cell drawn of it, with the rows and columns that
  remain, and a span is cut at the window's bottom and right edges, never
  running into a spacer (`covered` maps each covered cell to its anchor).
- **Columns are windowed too**, once a windowed sheet has more than
  three `COL_BLOCK`s (8) of them: `head(cFrom, cTo)` and `rows(..., cFrom,
  cTo)` draw the columns in sight plus a block either side, with one spacer
  column each side as wide as the columns it stands for, so the table keeps
  its width and the scrollbar is the sheet's. `colLeft` (declared lefts) says
  which columns are in view, measured past the sticky row numbers. **A row's
  height must not depend on which columns are drawn**: rows grow to fit
  wrapped text, and row 2 of the 273-column survey was 130 px over columns
  A–AF but 286 px over CS–FD, so scrolling sideways moved every row below
  it. Cells beside the window that would make their row taller (wrapped and
  wider than their text box, or a font taller than the row) are drawn into
  the spacer as invisible copies (`ghostsOf`: text from `attr(data-t)`, so
  not document text; stacked in one grid cell, so the tallest wins). On the
  survey that is ~150 copies, all in the header row, and its height and the
  row in mid-view match the whole-width table at every scroll position.
  Measured in the dev app, same file and script, 1.29.8 → now: 51.6 s → 27 s
  to the sheet, worst stall while opening 5.9 s → 0.33 s, 54,600 → 3,200
  cells in the DOM, each sideways block redraw 0.1–0.26 s (16-column blocks
  were 0.2–0.9 s). A picture anchored more than a block outside the window
  is not drawn until its cell is.
- **Find searches the data, not the DOM** (`services/flowSearchProvider.ts`).
  `useFlowSearch` walks the DOM, which here holds only the drawn rows, so a
  windowed `SheetView` registers a provider: `find` searches an index of every
  cell (capped at 100k matching cells), `reveal` draws the block around
  a match and paints it with the same `::highlight()` names. It scrolls to a
  match **once per activation** (`scrolledSeq`) — scrolling on every re-draw
  is exactly the snap-back bug recorded for PDF find.
- **Find is an index, built once and off the critical path**
  (`services/sheetSearch.ts`, 1.29.6). Scanning `textAt` per search was
  2.0-2.5 s on a 221 MB PSV (1,315,498 x 24 cells), on the main thread, once
  per keystroke: typing froze the window. The text is now copied once into
  **one Uint16Array** (lower-cased per code unit through a table, cells split
  by 1, rows by 10, `rowStart` per row) and each search is a loop over it:
  0.4 s, sliced so no task holds the thread over ~25 ms; a newer search
  cancels an older one (`findSeq`, and `searchSeq` in `useFlowSearch`, whose
  provider `find` may now return a promise; the bar shows "…" meanwhile). The
  index starts building when the find bar opens (`prepare`). Two traps found
  by profiling the app, not Node: an index of strings built in 3.6 s in Node
  and 15 s in the app — with ~2 GB of workbook on the heap each major GC costs
  0.6-1.6 s, and hundreds of MB of strings set them off; and `cellAt` built a
  `"r,c"` key for every cell even on a CSV, whose cell map is empty — 10 s of
  the build. Now 3.7 s in the app, no task over ~110 ms. Since the workbook
  moved into a worker (below) the index is built and searched there.
- **Opening it, measured in the app** (221 MB CP949 PSV, dev build): CP949
  decode 2.6 s (Node does it in 0.34 s), hucre's parse ~2 s, layout 0.66 s
  (`fitColumnWidths` walks rows once for all columns: 1.2 s → 0.4 s). Parse
  and layout hold the main thread, which is why the loader is drawn by a
  worker. **The decode no longer does** (`services/textDecode.ts`):
  a text file over 4 MB (CSV/TSV/PSV, Markdown) is decoded in a one-shot
  worker (`textDecodeWorker.ts`) — a copy of the bytes goes in, the string
  comes back; profiled on the same file, `decodeText` on the main thread
  4.0 s → ~0.2 s (the two copies). The wall-clock time to the sheet is the
  same; the window can redraw meanwhile. Where no worker can start it decodes
  in place.
- **The workbook lives in a worker** (`services/sheetBook.ts` the work,
  `sheetWorker.ts` the worker, `sheetHost.ts` the page's side). Parsing,
  layout, find's index and search, and the PDF's print layout all run there;
  the page asks for small things — a sheet's metrics (`SheetMetrics`: the
  `tableOpen`, `rowTop`, first window's markup), the markup of a block of rows,
  matches as an `Int32Array`, PDF pieces as markup. Handing the parsed workbook
  back instead was measured and is worse than parsing on the page: v8
  serialize + deserialize (what postMessage does) took 2.7 + 3.4 s for the
  PSV's rows against ~2 s of parsing, and 18 + 64 s for a styled 56 MB,
  43,935-row .xlsx. On the PSV the main thread's work while opening went from
  ~8 s (7.85 s worst stall) to ~0.5 s, and its heap no longer holds the
  ~2 GB workbook, so its GC pauses are gone too. On the styled 56 MB .xlsx
  (dev build, ~66 s to the sheet either way) the worst stall went from
  63.5 s to 5 s — and those 5 s were the page drawing and laying out its
  first window of every column, which windowing columns (above) cut to
  0.33 s. Rows now arrive
  asynchronously: `win` is the block wanted, `drawn` the last that arrived
  (the first window comes with the metrics), one request in flight. With
  shrunk spacers only the block still wanted is drawn, since a stale one moves
  the rows under the anchor; with true-size spacers any block is drawn. An
  anchor waits for its own block. Where no worker can start (tests) a
  `SheetBook` answers in the page. `cliBridge` (`topdf`) still reads in the
  page — it has no window to keep responsive.
- **Read-aloud reads the data, not the DOM**, from the row in view to the
  last row. `OfficeViewHandle.speechStream` hands the text over a part at a
  time (`SheetBook.speech`: cells in reading order, 20,000 characters or
  200,000 cells looked at per part), and `useTts.speak(chunks, more)` asks for
  the next part once reading is within the look-ahead of the end — a whole
  1.3 M-row sheet is weeks of speech and hundreds of MB of text. A unit's
  `page` names its cell (row × columns + column + 1); `speechTarget` draws
  the cell's block and scrolls it into view in a layout effect (a frame later
  `update` would already have asked for the old block), and the highlight
  searches that cell alone (`useSpeechHighlight` `scope`), so a value repeated
  down a column lights up in the row being read. The progress line is the row
  (`SpeechStream.fraction`), not the sentences handed over so far. Checked in
  the preview with a stand-in engine on 70,000 x 30 cells from row 50,000: the
  highlight followed across all 30 columns (scrolling sideways, then back for
  the next row), the second part followed the first with no cell missed, and
  the line read 71.6 % at row 50,090.
- Still windowed, and known: print covers the rows and columns drawn.

**PowerPoint** (`services/pptxDoc.ts`, `PptxView`). Each slide is rendered
with `renderSlide` into a box React lays out, not through the library's
`PptxViewer`, which owns its container's size and scroll. A slide is
its intrinsic-size element scaled by `--wz-slide-scale` (`.wz-slide`), so zoom
and resize change one custom property and re-render nothing; the default fits a
whole slide in the window (a portrait A4 deck fitted to width alone was taller
than the screen). **One slide costs 300–650 ms** — the library attaches it to
the page to measure its text — so `PptxView` renders the slides on screen first
and the rest on `requestIdleCallback`; front-to-back froze scrolling for ~10 s
on a 25-slide deck. Fullscreen is a slideshow (`ReaderFullscreen
layout="slides"`): one screen-sized snap section per slide, each key moves
exactly one screen, drawings are wiped per slide, hidden slides are skipped.
Pictures, video and audio a slide *links to* (`TargetMode="External"`) are
loaded from the network by the library; the desktop CSP refuses them and
`stripExternalMedia` removes them from the relationship parts before the model
is built, for the web build. Printing re-fits slides to the page width
(`--wz-slide-scale` in print CSS), and `printFlowDoc` repaints cloned canvases
(`copyCanvases`), since `cloneNode` copies a chart's canvas but not its pixels.

**Speaker notes** (the presenter's script) come from `pptxText` in
`services/ooxmlText.ts` — the same reader the MCP server uses, shared rather
than copied. They show in an amber box under each slide (single and two-page
view, not the grid), toggled by a toolbar button that appears only when the deck
has notes (`OfficePageInfo.hasNotes`). The fit leaves `NOTES_ROOM_PX` for the
box, or slide 1 opened with its notes below the fold. In the slideshow the
notes are **subtitles** (`SlideCaptions`: white on black boxes that hug each
line, bottom centre, portalled to `body`), on by default; `C` — also matched
by `e.code`, since with the Korean IME it arrives as `ㅊ` — or the translucent
CC button in the bottom-right corner turns them off. The button shows when the
mouse moves and hides after 5 still seconds. **Shift+F5 opens the slideshow on
the slide in view**: the shortcut used to pass App's PDF page counter (always
1 for Office) and `PptxView` ignored the start page anyway; it now gets
`fullscreenStartPage`, and re-scrolls to it on each resize until the first
key, wheel or click, since going fullscreen resizes the window after the
sections are laid out. **Read-aloud
reads the script, not the slide**: `OfficeViewHandle.speechText()` returns the
notes from the current slide on, slides without notes skipped, and `App` turns
the boxes on first, so the highlight has visible text to follow. A deck with no
notes reads the slide text as before.

**A deck with notes saves as a narrated video** (film button, desktop only —
the voice is the read-aloud engine). `services/slideVideo.ts` takes the deck's
PDF (`officeJobToPdf`, so hidden slides are out and slides look as they print)
and the shown slides' notes, voices each sentence (`useTts().synthesize`, the
reader's voice and speed) and encodes with WebCodecs through **mediabunny**
(MPL-2.0, lazy chunk): H.264 1080p (the slide's shape inside it) + AAC 96k.
The result is **one file**: the MP4 with the script inside as a switchable
subtitle track. 1.24.3 also wrote a copy with the captions drawn in, a `.srt`
and a `.vtt` — four files per talk, which the reader did not want. The reader
names the `.mp4` in the native save dialog (`video:pick`, before the work
starts) and it is written there (`video:write`, `electron/videoSave.ts`: the
path stays in the main process behind a one-use token). The very first
version used `showDirectoryPicker`, which asked for a folder instead of a name
and failed with "File picker already active" on a second press — the handler
is now busy from its first line.
Things that cost time to learn:
- **Audio pieces must be copies, never `subarray` views** (`pcmPieces`).
  mediabunny's AudioSample hands the encoder `data.buffer` and drops the
  view's byteOffset, so 1.24.3 spoke the first second of every sentence over
  and over ("안녕하세 안녕하세 …"). The tests had used a constant tone, where a
  repeated second sounds identical, and the real-voice check looked only at
  loudness. **Check content, not level**: decode the MP4's audio and correlate
  each sentence (located by its subtitle cue) with the engine's PCM — 1.24.3
  scored 0.02 after the first second, the fix ≥ 0.94 on all 15 sentences.
- **The caption track is tx3g, written by us** (`services/tx3g.ts`):
  mediabunny writes only `wvtt`, which desktop players do not list. The MP4 is
  re-laid out as ftyp, moov (+ a `sbtl` trak, language `kor`, alternate group
  2), the media, a caption mdat, with every stco/co64 moved by its box's
  shift. ffprobe reports `mov_text (tx3g)`; `ffmpeg -map 0:s:0 -f srt`
  gives back every sentence with its timing, and the reader confirmed the
  track switches on and off in PotPlayer. Browsers' `<video>` ignore in-file
  tracks.
- **Sound and picture must be added interleaved** by timestamp: a whole slide
  of audio ahead of its first frame deadlocked inside the muxer.
- **Slides render with `intent: 'print'`**: pdfjs's display rendering paces
  itself with requestAnimationFrame, which never fires while the window is
  hidden, so an export left running behind another window stalled.
- **The voice is the time, so it is batched and lighter.** Encoding a talk
  takes seconds; voicing it takes minutes. The video voices five sentences per
  pass of the model (`tts:synthesize-batch` → `engine.batch`, split back per
  sentence by `electron/ttsBatch.ts` — rows are padded to the longest, each cut
  to its predicted duration) at 5 refinement steps instead of reading's 8
  (`VIDEO_TOTAL_STEP`). On 15 real sentences in Node: x0.44–0.50 one by one at
  8 steps, x0.20 batched at 5; the reader judged the voice unchanged by ear.
  Checked against the engine: each batched clip is within 0.13 s of the same
  sentence voiced alone, in order. Reading aloud keeps 8 steps one at a time.
- **The engine is raised to above-normal priority for the job**
  (`ttsEngine.setBoost`, from the same `background-work` IPC). Windows moves
  the work of an app that is not in front onto the i7-12700F's efficiency
  cores: four sentences took 107 s behind another window, 52 s in front, 61 s
  behind it with the boost. Full deck behind another window: ~16 min without,
  5 min 24 s with (91 sentences, 13:05). Back to normal afterwards.
- **Background throttling is off for the length of the job**
  (`background-work` IPC → `webContents.setBackgroundThrottling`, restored in
  `finally`). Measured in the packaged build with the window behind others: a
  1 s timer took 4.75 s and the export ran at ~22 s per sentence; with it off,
  the 29-slide deck (91 sentences, 13:11 of real voice) took 4 min 40 s.
- **Frame times sit on a 1/30 s grid** (`snapToFrame`): the muxer stores them
  at that rate, and two moments closer than a tick shared a timestamp —
  FFmpeg warned "non monotonically increasing dts". A slide's frames stop
  before its snapped end, which is exactly where the next slide starts.
- **Size is the fades.** Frames are variable-rate (only fades, caption
  changes and a 5 s heartbeat); a repeated frame costs a few hundred bytes,
  but a blended fade frame ~100 KB — more than a key frame. Key frames every
  2 s plus a 0.5 s fade at 30 fps made a 6-minute deck 46 MB; one key frame per
  slide and a 0.3 s fade at 10 fps (two blended frames) make it ~1.3 MB per
  minute (real voice, 6 slides: 2:06 → 2.7 MB).
- Pacing (`services/slideTimeline.ts`): 0.6 s before the first word, 0.35 s
  between sentences, 1 s after the last, 3 s for a slide without notes; a
  caption stays until the next replaces it.

The views zoom with CSS `zoom` on a wrapper (sizes are absolute: pt, mm, px),
and **not** on the element marked `FLOW_PRINT_ATTR` — print clones that element.
`ReaderFullscreen` takes `layout="page"` for Word and sheets: no white card,
scaled with `zoom` instead of font size. The slideshow (`layout="slides"`)
**hides its scrollbar** (`.wz-no-scrollbar`): it took its width from the screen
and a slide fitted to the whole screen overflowed into a scroll.

**Word pages are split by height** (`services/docxPaginate.ts`). docx-preview
breaks only where the file says — explicit breaks and Word's own
`lastRenderedPageBreak` marks (`ignoreLastRenderedPageBreak: false`). A file
Word never laid out (tool-generated; all six real samples) has neither and was
one endless page: "1 / 1", one thumbnail, a PDF without margins after page 1.
`paginateDocx` measures each page in the live DOM and moves what overflows the
paper to a new page with the same header and footer, block by block and row by
row through a table; a single block taller than a page stays put. It runs in
`DocxView`'s layout effect, again whenever the body is remounted (fullscreen).

**Section breaks start pages** (`services/docxSections.ts`). In that mode a
section break alone is no page break to docx-preview, and it never looks for
the marks inside tables: a cover page followed by a section opening with a
table (Word's mark sits in the first cell) was one page holding both sections,
with the cover's header and footer. `breakBetweenSections` edits the parsed
model before `renderDocument`: the paragraph ending a section gets the page
break `<w:br w:type="page"/>` parses to (drawn as nothing) when the next
section is not `continuous`/`nextColumn` and nothing there breaks already —
a mark at the start of the next paragraph would otherwise leave a blank page.
A page holding a continuous section break has several `<article>`s;
`paginateDocx` measures them all and takes the later ones along when it cuts.

**Save as PDF** (`services/officePdf.ts`). Each view builds a `PdfJob` — print-
ready DOM plus `@page` rules — and `officeJobToPdf` puts it in `#wz-print-root`
(the print stylesheet hides the app) and asks the main process to
`printToPDF` the page (`print-to-pdf` IPC: `preferCSSPageSize`, zero margins,
no options from the renderer). Text stays selectable. Checked in Electron with
real files and read back with pdfjs: 25-slide deck → 25 pages at slide size
(4.6 s, hidden slides left out, as PowerPoint does); landscape Word document →
4 landscape pages, each Word page printed at its own size through a named
`@page` (`wzpN`) with margin 0, since the page already carries Word's margins,
header and footer (1.3 s); the quote with logo and seal → 1 page (0.5 s);
50,000-row CSV → 1,050 pages (36.6 s). Sheets print as Excel saves a PDF: A4,
18/19 mm margins, no gridlines or headings (`layoutSheet(..., { print: true })`,
gridlines only if `pageSetup.showGridLines`), scaled to the paper's width,
landscape when the sheet is wider than portrait — and a large sheet in
3,000-row pieces, printed in turn and joined with pdf-lib.
- **One print layout at a time.** printToPDF prints the whole page; two layouts
  in it at once (Ctrl+S pressed twice) gave a deck PDF with every slide twice
  and a next document's PDF that began with the deck. `withPrintLayout` queues,
  and App guards the save with a ref (`officeSaveBusy`), not state.
- Printing uses the same job (`printOfficeJob` → `window.print()`), so a slide
  prints on slide-size paper; only a many-piece sheet falls back to the rows on
  screen, with a toast pointing at the PDF save. The web build has no
  printToPDF: its save opens the print dialog on the same layout.
- **One print preview for every format (desktop).** A PDF, HWP or picture
  opened the in-app `PrintPreviewModal` while Office, Markdown and mail went
  straight to the bare Windows dialog (Electron has no Chrome print preview),
  so the reader saw a different window per file. Now `handlePrintAny` builds
  the job (Markdown and mail: `flowPdfJob` of the element marked
  `FLOW_PRINT_ATTR`), `usePrint().previewThenPrint` makes its PDF with
  `officeJobToPdf`, shows its pages (`services/printPreview.ts`) in the same
  modal, and confirming prints the **job**, not the pictures — paper still
  gets text. The web build keeps the browser's own preview; a many-piece sheet
  keeps the fallback above. Checked in the packaged app with a deck, a Word
  file, Markdown and a sheet (~1.4 s to the preview).
- **Pages and orientation are chosen in that preview, not the OS dialog**
  (1.29.14). `window.print()` opened the Windows dialog knowing nothing of
  the document: a portrait file came up as 가로, and a custom range typed
  there failed. The preview takes a range (`utils/pageRange.ts`: `1-3, 5`,
  `2~4`, `7-`; a page past the end is refused inline), and
  `services/printDialog.ts` opens the dialog through `print-page`
  (`webContents.print`, `silent: false`) with `landscape` from the pages'
  shapes and, for text jobs, `pageRanges`; picture jobs mount only the chosen
  pages and add `@page { size: portrait|landscape }`. Only those two values
  cross IPC (`printPageOptions`). The web build keeps `window.print()`.
  **The Windows 11 dialog's Korean orientation labels are swapped**: the
  tall-page icon reads 가로 인쇄 and the wide one 세로 인쇄 (seen Dec 2026).
  A portrait document opens on the tall icon and prints portrait; only the
  word is wrong, and it is Windows' text, not ours. The 1.29.14 report of
  "a portrait file came up as 가로" may have been this all along.
- **printToPDF paints `@page` margins with the window's background**, the
  dark `#111827` of `app.html`, not the document's: Markdown, mail and sheet
  PDFs (which have margins) came out framed in black. `withPrintLayout` adds
  `@page { background: white }` to every job.

### Coordinate system

Annotations are stored in **PDF-point space** (independent of zoom/scale).

- `effectiveZoom = PDF_RENDER_SCALE * zoom` (render scale 1.5 × user zoom)
- Screen → stored: `toStoredCoords(x, y, effectiveZoom)` → divides by effectiveZoom
- Stored → screen: `toScreenCoords(x, y, effectiveZoom)` → multiplies by effectiveZoom
- For pdf-lib export, points go through the page's viewport, inverted
  (`viewportToPdf`: /Rotate and CropBox, y flipped)
- **A turned stamp, signature or text edit pivots on its top left corner (x/y),
  clockwise** — Konva's convention, and the stored one. pdf-lib turns
  counter-clockwise about the bottom left, so `boxPlacement` (pdfExporter)
  places the turned corner and negates the angle; `drawAnnotations` turns the
  canvas about x/y. Until Dec 2026 each path had its own pivot: a turned
  stamp moved in print and in the saved PDF, watermarks sloped the other way in
  a PDF, and on a page with /Rotate or an offset CropBox even an unturned stamp
  was saved in the wrong place. `turnedMarks.test.ts` reads the corners back.
- **A watermark's font size is points too.** The screen divided it by the render
  scale and showed 48 pt as 32 until 1.29.23, while print and the PDF drew 48;
  it also wrapped a long text that the saved file keeps on one line
  (`WatermarkNode`).

### State management (App.tsx)

All state lives in `App.tsx` (no external store). Key state:

| State | Purpose |
|---|---|
| `file / fileBytes` | Current PDF — `fileBytes` kept separately for export |
| `zoom` | Display zoom multiplier (0.1–3, step 0.1). Does NOT affect render cache. |
| `rotation` | Page rotation: `0 \| 90 \| 180 \| 270` degrees |
| `viewMode` | `'single' \| 'spread' \| 'grid' \| 'fullscreen'` |
| `fullscreenLayout` | `'single' \| 'spread'` — captured from `viewMode` when entering fullscreen |
| `appMode` | `'viewer' \| 'editor'` — hides annotation tools in viewer mode; entering `editor` also opens the page list |
| `activeMode` | `'select' \| 'stamp' \| 'signature' \| 'watermark' \| 'pen' \| 'rectangle' \| null` |
| `pendingStamp / pendingSignature` | Image data URL awaiting placement click |
| `scrollToPage` | Target page number for programmatic scroll (cleared after use) |
| `currentPage` | Currently visible page number (1-based) |
| `isExporting` | Boolean blocking UI during export operations |
| `isPanelOpen` | Whether the left Pages panel is open |
| `isPageOperating` | Boolean blocking UI during page insert/delete/reorder operations |
| `toast` | `{ id: number; message: string } \| null` — current toast notification |

### Component tree

```
App
├── ActionBar          ← The chrome: tool rail (+ edit rail while editing) on the left,
│                        thin title bar on top, the document area as its children —
│                        see "Toolbar layout". A padlock means a password, never a mode
│                        (see "Encrypted documents"); editing is the pencil switch.
├── PagePanel          ← Left sidebar: thumbnail strip, multi-select, drag-reorder, add/delete pages
│                        readOnly={appMode === 'viewer'} — visible in both viewer and editor modes
├── Toast              ← Fixed bottom-center auto-dismissing notification (2500ms)
├── [hidden file input] ← Double-click empty area to open (only when NOTHING is open —
│                        Markdown and mail have no pdfDoc, and testing that alone
│                        threw up the picker on a double-click meant to select a word)
└── main
    └── PdfViewer
        ├── (single)   → LazyPdfPage × numPages (IntersectionObserver-gated)
        ├── (spread)   → SpreadView → LazyPdfPage pairs
        ├── (grid)     → GridView → LazyPdfPage × numPages at zoom=0.3
        └── (fullscreen) → FullscreenView → PdfPage(s) (1 or 2 depending on fullscreenLayout)
```

`LazyPdfPage` wraps `PdfPage` and mounts the Konva Stage when the container comes within 400px of the viewport, and unmounts it again once it is two screens away — the render cache makes re-mounts cheap. See "Page memory is bounded".

**Two-page rows are cut around wide pages** (`utils/spreadLayout.ts`). A page
whose width-to-height ratio is over 1.25x the document's median *and* landscape
as displayed (an A3 drawing or a sideways A4 among portrait A4s) gets a row of
its own, and pairing restarts after it; a deck of landscape slides still pairs.
Sizes come from `usePageSizes` (page dictionaries only, cached per document,
read only while a two-page layout is shown); until they arrive rows are plain
pairs. The two-page presentation uses the same rows, so `FullscreenView` keeps
any page as `currentPage` and shows the row containing it, and the presenter
key/wheel hooks move by `nextPage`/`prevPage` rather than a fixed step.

**The page grid packs to the window** (`GridView`). It was a fixed three
columns, so on a wide window each third dwarfed its thumbnail and the pages sat
far apart. Columns are now the median page width at the grid scale,
`repeat(auto-fill, …)`, and a page wider than that (landscape among portrait)
spans as many columns as it needs. Sizes come from the same `usePageSizes`.

`PdfPage` = Konva `<Stage>` with four layers: background (`KonvaImage`) + `AnnotationLayer` + in-progress drawing preview + the Ctrl+drag region highlighter.

### Performance notes

- `PdfPage` and `AnnotationLayer` are wrapped in `React.memo`.
- `pageAnnotations` inside `PdfPage` is memoized with `useMemo` — gives `AnnotationLayer` a stable reference.
- Ctrl+scroll zoom is handled via a passive-false wheel listener on `<main>` in App.tsx (disabled in `fullscreen` and `grid` modes). It zooms **around the pointer** (`utils/zoomAnchor.ts`): the page under it and the point on it as fractions, restored in a layout effect on `zoom` — not the scroll offset times the zoom ratio, which drifts by the unscaled gaps between pages.
- `PdfViewer` is `React.memo`: every prop App passes is stable, so the page list is not rebuilt when the page in view changes, read-aloud ticks, or a toast shows.
- **Zoom does not rebuild text layers.** `PdfTextLayer` renders once per page (and rotation); a zoom calls pdfjs `TextLayer.update`, since position and font size already follow `--total-scale-factor` in CSS. Rebuilding meant a fresh `getTextContent` from the worker for every mounted page on every zoom step, the page on screen queued behind the rest, and the reader's selection lost.
- **Find re-renders only what it touches.** Match → item mapping is one forward pass per page (it was matches × items), and moving to the next match swaps the highlight array of two pages only (`PdfViewer` keeps every other page's array identical, so memoised pages skip).
- **`SpeechHighlight` measures for itself.** Its rectangles are re-measured every scroll frame while reading; held in App, that re-rendered the whole app ~60 times a second.
- **Thumbnails render only rows in view** (`useThumbnails` + an IntersectionObserver on the panel list), cached per document, and shrink an already-rendered page raster when there is one. They used to render every page on opening the panel — the whole of a 1.38 GB ranged PDF pulled in — and copy the array per page (quadratic).

#### Page memory is bounded

Measured by arithmetic on an A4 page at dpr 1.25: a mounted page held its
raster (~3 MB at fit-page, ~15 MB at fit-width) plus a Konva scene and hit
canvas per layer (~7 MB / ~45 MB), and nothing was ever released — pages
stayed mounted once seen and the render cache had no limit. Reading a 223-page
document to the end came to ~2.2 GB at fit-page. Three changes, each needed:
- `useInViewport` is two-sided: mount at 400px, unmount beyond `200%` of the
  viewport. A page that leaves keeps a placeholder of its **own measured size**
  (scaled with zoom) — the generic Letter placeholder would change the height of
  every page above the reader as they unmount, and the document would jump.
- The render cache evicts least-recently-used rasters over a 512 MB budget,
  never one that is on screen (`retainPage`/`releasePage` from `usePdfPage`).
  Eviction only drops the reference; a caller still using a canvas (OCR, print)
  keeps it alive.
- `AnnotationLayer` is mounted only on pages that have annotations.
- Anything that animates "on mount" now plays on every scroll back, since pages
  remount. The OCR reveal flash did exactly that after a whole-document run —
  it read as the page being recognized again — so `PdfPage` plays it only for a
  result that arrived while the page was mounted (`PdfPage.ocrReveal.test.tsx`).
- `renderPage` calls pdfjs `page.cleanup()` once the raster exists: pdfjs keeps
  every image it decoded for a page until told otherwise (~220 MB over a
  200-page image-heavy document).
- `FullscreenView` manages its own zoom state (auto-fit on page change, Ctrl+scroll override). ESC calls `document.exitFullscreen()` first; `onExit()` is triggered by the resulting `fullscreenchange` event — this avoids the "window shrinks after React unmount" artefact.

### Bundle splitting & lazy loading

The renderer bundle is split so the initial chunk only contains code needed for the first paint. Everything optional is lazy-loaded on demand:

| Lazy chunk | Triggered by | Why it's lazy |
|---|---|---|
| `services/pdfExporter` | Export → PDF | pdf-lib (~200 KB) only needed at export time |
| `services/htmlExporter` | Export → HTML | base64 encoding helper |
| `services/imageExporter` | Export → Images | JSZip (~100 KB) only needed at export time |
| `services/pdfPageService` | Page CRUD ops | Shares pdf-lib with the PDF exporter |
| `services/hwpEngine` | Opening a HWP/HWPX file | @rhwp/core WASM; not loaded for PDF-only use |
| `services/heicWorker` | Opening a HEIC/HEIF picture | libheif + libde265 wasm (~2 MB), only in this worker |
| `components/office/DocxView` | Opening a .docx | docx-preview (~75 KB) |
| `components/office/SheetView` | Opening a spreadsheet | 10 KB; hucre's readers (~190 KB) are in `sheetWorker` |
| `components/office/PptxView` | Opening a .pptx | pptx-renderer + ECharts (~1.1 MB) |
| `services/slideVideo` | Save a deck as video | mediabunny (MP4 muxing over WebCodecs) |
| `components/modals/SignaturePad` | Editor → Signature | Canvas drawing UI |
| `components/modals/WatermarkConfig` | Editor → Watermark | Form UI |

`vite.config.ts` declares a manual chunk for `react` / `react-dom` only. Modals and the viewer subtree load through `<Suspense>` boundaries in `App.tsx`.

**Only list a library in `manualChunks` if the FIRST PAINT genuinely needs it.**
Forcing a lazily-used library into a manual chunk makes rolldown hoist that chunk
into the entry's *static* graph (an `import "./vendor-x.js"` at the top of the
entry plus a modulepreload) — which silently cancels any `React.lazy` /
dynamic-import work done to keep it off startup. This has bitten twice: the OCR
runtime (which then evaluated at startup and hit the CSP), and pdfjs + konva
(~730 KB paid on every cold launch for code an empty viewer never uses).

**`prefetchViewerChunks` (App.tsx)** — deferring the viewer fixed startup but
moved the cost: the common desktop flow is double-clicking a PDF, so the app
booted fast and then sat on the Suspense fallback while the viewer downloaded.
The chunks are now fetched on an idle callback right after mount, so first paint
still needs only the entry chunk and `<Suspense>` resolves without ever showing
its fallback. If you add a heavy view, prefetch it the same way.

### Custom hooks (src/hooks/)

App.tsx is kept thin by extracting feature bundles into hooks. Each owns the state it needs, returns just the handlers, and lazy-imports any heavy dependencies internally.

| Hook | Returns | Notes |
|---|---|---|
| `useAnnotations()` | annotation state + CRUD + `remapAnnotations`, `clearMarkups` | Sole source of annotation state |
| `usePdfDocument(file)` | `{ pdfDoc, numPages, isLoading, error, kind, email, markdown, password… }` | Wraps pdfjs `getDocument` lifecycle; detects the format |
| `useFitZoom({ pdfDoc, viewMode, rotation, setZoom })` | `{ calcFitZoom, fitWidth }` | Auto-fit on doc/view/rotation change (debounced 80 ms) |
| `usePrint({ …, onError })` | `{ handlePrint, previewPages, confirmPrint, cancelPrint, … }` | Re-renders each page at 300 dpi as PNG (`services/printRaster.ts`; 180-dpi JPEG until 1.29.19 printed visibly soft), composites annotations (`services/annotationCanvas.ts`, shared with HWP→PDF), previews as Blob URLs; listens to `wz-print` |
| `useExporters({ ... onSuccess })` | `{ isExporting, handleExport{Pdf,Html,Images,Exe} }` | Lazy-imports services; surfaces a single `isExporting` for UI gating |
| `usePageOperations({ fileBytes, onResult })` | `{ isPageOperating, handle{Delete,InsertBlank,InsertFromPdf,Reorder}Pages }` | Shared `runOp` wrapper handles try/catch + state flips |
| `useThumbnails(pdfDoc, numPages, listRef)` | `thumbnailOf(page)` | Renders only rows in view, cached per document |

### Page management

Page CRUD operations are handled by pure functions in `src/services/pdfPageService.ts` (uses **pdf-lib**). All functions return `{ newBytes: ArrayBuffer, pageMapping: Map<number, number> }` so callers can remap existing annotations via `useAnnotations().remapAnnotations(mapping)`.

**They edit the document in place** (`saveCompact`). Until this release each
one rebuilt a new document page by page with `copyPages`, which silently
dropped the bookmarks, the form (fields stopped being fields after any page
edit), named destinations and the document properties — and copied a font or
image shared by many pages once per page. Now: delete is `removePage` then
`pruneRemovedPages` (bookmarks to the pages lose their destination, links to
them and fields that only lived there go, named destinations to them are
forgotten); reorder writes the new order straight into the root `/Pages`
(`setPageOrder`, inherited resources/boxes/rotation pushed onto each page
first — pdf-lib cannot reinsert pages into an emptied tree); and
`collectGarbage` drops what nothing reaches from the trailer, since pdf-lib
writes every object it holds. `services/pdfStructure.ts`, after PdfCraft's
`crates/organize`.

**Inserting a file** (`insertDocument`) follows PdfCraft's import rules: before
copying, each source annotation loses /P and /StructParent and each link's
destination (explicit, named or GoTo) becomes a page *index* — otherwise
pdf-lib's copier follows those references and drags source pages in as
unreachable copies; after copying, indexes become the copies' refs (a link to a
page that did not come along is dropped), /P is the new page, the file's
top-level fields join `/AcroForm /Fields` (a taken name becomes `name-1`; /DA
and /DR fonts come along), and its bookmarks are added under one bookmark
named after the file at its first page, placed among the top-level bookmarks
in page order. `pdfStructure.test.ts` reads all of it back through pdf.js;
pdf.js's `getFieldObjects` returns nothing in Node, so fields are checked
through pdf-lib's form. Checked on `public/sample.pdf` (Chrome's internal
links): delete, reverse and self-insert keep every link resolvable.

| Function | Description |
|---|---|
| `deletePages(bytes, pageNums, password?)` | Remove one or more pages (1-based); surviving pages are remapped |
| `insertBlankPage(bytes, afterPage, password?)` | Insert a blank page the size of the page before it after `afterPage` (0 = prepend) |
| `insertPagesFromPdf(bytes, srcBytes, afterPage, password?, srcName?)` | Insert all pages of another PDF after `afterPage`, its links, fields and bookmarks working (see below) |
| `reorderPages(bytes, newOrder, password?)` | Reorder pages according to a permutation array |
| `extractPages(bytes, pageNums, password?)` | Copy the given pages into a new PDF ("선택 저장") |

`useThumbnails(pdfDoc, numPages, listRef)` — renders thumbnails at `THUMBNAIL_SCALE=0.2` (JPEG 0.8) for the rows of `listRef` marked `THUMB_PAGE_ATTR` that are in view, cached per document. Returns `thumbnailOf(page)`.

`PagePanel` (`src/components/panel/PagePanel.tsx`) — left sidebar showing thumbnails:
- Click to navigate, Ctrl/Shift-click for multi-select
- Drag-and-drop reorder (HTML5 drag API)
- Toolbar: Insert blank page, Insert from PDF, Delete selected pages
- `readOnly` prop: hides toolbar, disables drag, disables Delete key listener — used in Viewer mode
- Delete key shortcut: fires `handleDelete` when `!readOnly && selected.size > 0` and focus is not in an input/textarea

### Theme and reading colours

`hooks/useAppearance.ts`: theme light / dark / follow the system (a `dark`
class on `<html>`; Tailwind's `dark:` variant is declared on that class in
index.css, so the reader's choice wins over the media query), and reading
colours normal / sepia / night (`data-reading` on `<html>`). Dark darkens
`--wz-canvas` (title bar, page background) but keeps pages white, as PdfCraft
does; the main process repaints the window buttons to match
(`appearance:titlebar` → `setTitleBarOverlay`, and `titleBarColors(startsDark())`
at window creation). A dialog's backdrop cannot cover those buttons (Windows
draws them), so they sat bright over a dimmed window: every backdrop carries
`data-wz-dim="<opacity>"` and `services/titleBarDim.ts` darkens the buttons
by that much while one is open (`titleBarColors(dark, dim)`). A full-height
dialog leaves the top 32 px free (print preview `pt-10`). `backdrops.test.ts`
fails for a backdrop without it. Reading colours are a CSS filter on the **page raster
only** — the first canvas of each page's Konva stage — so stamps, signatures
and markup on their own layers keep their colours; Markdown and mail pages
(`data-wz-reading-surface`) are filtered whole; never in print. Stored in
`userData/appearance.json` through IPC on the desktop (localStorage would
freeze the packaged app), localStorage on the web. Set from the rail's 화면
menu or the palette.

### Comments: highlight, underline, strike-through, notes

Review marks that travel with the file, after PdfCraft's annotation model and
Acrobat's output. Types `highlight` / `underline` / `strikeout` (`rects`: one
box per marked line, viewport points) and `note` (an icon at x/y), all with
`CommentFields` — contents, author, dates, `replies`, `done`.

- **Made from a text selection.** With a mark tool armed, letting go of a
  selection marks it (`PdfPage`, a document `mouseup`/`touchend` listener per
  mounted page): each page takes the part of the selection on it, so a
  selection across a page break marks both. `selectionToRects` turns client
  rects into page points through the view's rotation and merges a line's
  spans (`mergeLineRects`); `rangeText` quotes it (pdf.js ends a line with a
  `<br>` that has no text). The tool stays armed and the mark is not selected.
  A note is placed by a click on the stage, selected, and its pop-over opens
  ready to type (`autoFocus` for an empty comment).
- **Drawn as elements, not on Konva.** `CommentMarks` sits inside the rotated
  box over the page picture, `pointer-events: none` (selecting text through a
  highlight must work), highlights with `mix-blend-mode: multiply` so text
  stays black. A click finds a mark by position (`commentAt` in
  `handlePageClick`), because the text layer lies over it. Notes and the
  pop-over (`PageComments`) are in the turned box above the text layers.
  `handlePageClick` ignores clicks on the Konva stage: Konva acts on pointerup,
  so the note a click just placed was selected and then closed by that click.
- **Comments panel** — a tab of the page list (`CommentsPanel`): by page,
  search over contents / quoted text / thread / author, filter open / done.
  `CommentBody` is shared by the pop-over and the panel, so they offer the same
  things; contents are a draft committed on blur (one undo step, not one per
  letter). The author comes from `userData/comment-author.json`, starting as the
  OS account name (`electron/commentAuthor.ts`), editable at the panel's foot.
- **Saved as real annotations** (`services/pdfComments.ts`): /Highlight
  /Underline /StrikeOut with /QuadPoints and a form-XObject appearance
  (highlight under a Multiply ExtGState), /Text notes, a /Popup for each, replies
  as /IRT /Text annotations with an empty appearance, "done" as a hidden reply
  with /State Completed /StateModel Review. Stored coordinates are the page's
  viewport (its /Rotate applied, CropBox at the origin); `viewportToPdf` is
  pdf.js's viewport transform inverted — tested on a /Rotate 90 page with an
  offset CropBox by reading back /QuadPoints through pdf.js. **Dates, /NM and
  /State are plain strings**: written as UTF-16 hex strings, pdf.js read the
  dates as garbage and the state was never matched. HWP and pictures get the
  same annotations on the PDF they save. Print draws the marks
  (`drawAnnotations(..., { comments: true })`).
- **A file's own comments open as editable ones** (`services/pdfCommentImport.ts`,
  `hooks/useCommentImport.ts`): (1) before any render of a PDF page its
  comments are marked `noView`/`noPrint` in pdf.js's annotation storage and the
  page is drawn with `annotationMode` ENABLE_STORAGE (`commentRenderParams`, in
  pageRender, print and thumbnails), so nothing shows twice; (2) the comments
  are read in the background — `getAnnotations({ intent: 'any' })`, since the
  display list leaves out hidden annotations and a review state is one — with
  their marked text recovered from the page's text items; (3) on save the
  original objects (`refs`: pdf.js ids "12R", popups and replies included) are
  taken off their pages (`replacedAnnotations`) and the comments written anew.
  Imports are added without making the document unsaved (`savedState` grows
  with them) and with an `importKey`: a page edit reloads the file, and keys
  stop that from importing them twice — or bringing back one the reader deleted.
  The EXE carries the original unless a comment was added, changed or deleted
  (`isPristineImport`). pdf.js 6 has no `convertToViewportRectangle`; corners
  go through `convertToViewportPoint`.
- The selection save extracts from what "PDF 저장" would write, and images
  export draws a page as print does, so both carry the marks made here (until
  1.29.23 they carried the file's own only).

**The text layers turn with the page.** pdf.js lays its spans out on the
unrotated page and marks the layer `data-main-rotation`, leaving the turn to
CSS we never had: at 90° the layer stayed upright (and React gave it the turned
box's sides), so selecting, find highlights and marking text all landed on the
wrong words. `index.css` now turns `.pdf-text-layer[data-main-rotation]` as
pdf_viewer.css does, `PdfTextLayer`/`OcrTextLayer` keep the unrotated size, and
the OCR/HWP layer takes `rotation` too. Checked in the preview: a highlight made
at 90° matches its span to the pixel at 90° and at 0°.

### Forms (AcroForm) and Fill & Sign

**Form fields are filled in place, in viewer mode too** — that is what a
reader is for. `services/pdfForms.ts` reads each page's fillable widgets
(text, check box, radio, list/combo; not push buttons or signature fields)
from pdf.js, and `components/forms/FormLayer` lays real controls over them on
the unrotated page, turned by `.wz-form-layer[data-main-rotation]` like the
text layers. The widgets are hidden from the page picture (`noView`, in the
same pass as comments), so an edited value never shows twice.
- **Values are annotations**: one `formValue` per field name (a field may have
  widgets on several pages), so undo, "unsaved", autosave and the EXE need
  nothing new. `setField` in App drops the override when the value goes back
  to the file's own.
- **Text is stored per pause, not per letter** (`hooks/useDraftCommit`): the
  control shows a draft keyed to the stored value, stored 0.7 s after typing
  stops, on leaving the field, or on unmount. Committing on blur alone lost
  what was typed when Ctrl+S was pressed with the caret still in the field;
  re-keying the input to show an undo moved the caret. The comment box and
  Fill & Sign text use the same hook.
- **Printing** renders with the `print` intent (`usePrint`), which ignores
  `noView`: pdf.js draws the fields from the values `applyFormStorage` puts in
  its annotation storage (Korean through its FakeUnicodeFont).
- **Saving** (`services/pdfFormFill.ts`, pdf-lib's form API, found by
  `instanceof` — class names do not survive minifying): each field is set and
  its appearance redrawn in Noto Sans KR when a value needs Hangul; a field that
  refuses is left as it was, and an appearance that cannot be drawn sets
  /NeedAppearances. Kept apart from pdfForms so pdf-lib stays off the viewer chunk.

**Fill & Sign** (`components/fill/`, `services/fillMarks.ts`) is for forms
without fields: the edit rail's 채우기 menu arms the `fill` mode with a tool —
typed text, ✓ ✕ ● ─, or today's date — and each click places one (the tool
stays armed; Esc puts it down). Items are `fill` annotations, moved by
dragging, sized from the little bar above a selected one, and an empty text
item disappears when left. They are saved **into the page content**, like
stamps, through the viewport transform (`viewportToPdf`), with text turned on
a /Rotate page so it reads where it was typed; print and HWP/picture saves
draw them on the canvas. One shape table (`markShape`) serves screen, print
and PDF.

### Redaction that removes (가리기)

A black box over text leaves the text in the file; marks here are applied
by **rebuilding each marked page** (`services/redact.ts`,
`services/redactRuntime.ts`): pdf.js draws the page unrotated at 300 dpi
(`intent: 'print'`, annotations off, capped at 8,000 px a side), the boxes
are painted black a pixel past each edge, and the page's content and
resources are replaced by that one image — old fonts, images and text go
with `collectGarbage`. The page's words **outside** the marks come back as
invisible text (`drawInvisibleRuns`, words from `wordsOfPage`, OCR's on a
scan), so the rest stays searchable. Annotations whose /Rect touches a mark
go with their pop-ups and replies, fields that lost their widgets with
`pruneRemovedPages`; "숨은 정보" removes /Info (pdf-lib fills it at load,
so clearing it after loading leaves it empty), XMP, attachments (name tree
and FileAttachment annotations), document scripts and /PieceInfo. The result
is read back and **fails closed**: any word more than a point inside a mark
throws `RedactionNotVerified` and the document is left as it was.

This is not PdfCraft's method (it cuts glyphs, image pixels and paths out of
the content streams and keeps vectors) — rewriting content streams was the
part judged too risky to port; a redacted page is a picture instead. Pages
without marks are untouched.

- Marks are `redact` annotations (rects in viewport points), made by
  selecting text (`redact` mode, like a highlight) or dragging a box
  (`redactArea`, the rectangle draft), or by **찾아서 가리기**
  (`findInWords`: personal-information patterns — resident numbers, mobile
  and landline numbers, e-mail, Luhn-checked card numbers, business numbers —
  or typed text, over the page's words joined with spaces, each match marked
  over the share of each word it covers). Shown hatched with a red edge until
  applied; click selects, Delete removes.
- **A PDF with marks pending is never saved** (`exportPdf` throws a message
  saying to apply first): the words would still be under them. Applying is one
  undo step (marks, overlapping comments and the file together).
- PDF only; the edit rail's 가리기 menu holds the tools, find, apply (with
  count) and clear.

### Digital signatures and incremental save

`services/pdfSignatures.ts`, after PdfCraft's `crates/sign`; CMS through
**pkijs + asn1js** (BSD-3, PeculiarVentures, over WebCrypto — pinned exact;
they were already in node_modules through electron-builder).

- **Reading** (`readSignatures`, `useSignatures` — pkijs is only fetched for a
  file with a `/ByteRange`): every `/FT /Sig` field with a value; the bytes its
  /ByteRange covers are checked against the CMS (`adbe.pkcs7.detached` and
  CAdES through `SignedData.verify`, `adbe.pkcs7.sha1` by comparing the
  encapsulated digest), RSA and ECDSA. Shown as a badge beside the title and a
  panel: valid (nothing changed / changes appended after it), broken, or
  unreadable; DocMDP certification level. **Identity is not checked** — no
  trust list — and the panel says so.
- **Saving a signed file is an incremental update** (`exportPdf`:
  `hasSignatures` and no password change → `PDFDocument.load(…, {
  forIncrementalUpdate: true })`). `@cantoo/pdf-lib` 2.11 records every changed
  object itself (`registerObjectChange` on dict/array edits) and `save()`
  appends only those; the signed bytes stay a prefix of the file
  (`pdfSignatures.test.ts` checks byte for byte). Page edits and redaction still
  rewrite the file — a toast says the signatures are broken.
- **Signing** (`signPdf`): a .pfx/.p12 is opened in the renderer
  (`readPfx`: PBES2/AES files — OpenSSL 3 and current Windows; TripleDES/RC2
  ones fail with a message, WebCrypto has no DES), the document as "PDF 저장"
  would write it gets a `Signature<n>` field (visible box with "서명: CN",
  time and reason in Noto Sans KR when needed, or invisible), saved
  incrementally without object streams so the placeholders are plain text:
  `/ByteRange [ 0 /********** … ]` (pdf-lib writes arrays as `[ a b ]`, with
  the spaces) and a 16 KB `/Contents` of zeros; the range is written into the
  placeholder, the rest hashed (SHA-256), signed with signed attributes
  (contentType, signingTime, messageDigest) and the hex written in. Signing
  again keeps the first signature valid. Saved as `<name>_signed.pdf` (picker
  asked first, while the click counts) and reopened. Test certificates:
  `src/services/__fixtures__/test-signer*.p12` (self-signed, password
  `test1234`). Korean 공동인증서 (NPKI signCert/signPri with SEED) is not
  supported.

### Reduce file size (용량 줄이기)

Save menu → 용량 줄이기 (PDF): `services/pdfOptimize.ts`, a sized-down port
of PdfCraft's `crates/optimize`. Like a page edit, it replaces the file (one
undo step) and the reader saves as usual.
- **Images by where they are drawn**: `scanContent` is a small content-stream
  tokenizer (strings with escapes and nesting, dictionaries, hex strings and
  inline images are skipped so their bytes are never read as operators);
  `imageUses` follows q / Q / cm / Do through form XObjects (12 deep, else the
  image is marked unmeasured and left alone) and keeps each image's smallest
  drawn size. Above the preset's ppi (Standard 225→150, Screen 144→96, High
  300→200) an image is resampled on a canvas (`optimizeRuntime.ts`
  `canvasCodec`) and stored as JPEG — only if smaller. JPEGs and 8-bit
  DeviceGray/RGB images whose filters pdf-lib can undo; masks, SMasks,
  /Decode, predictors (pdf-lib's decoder has none), CMYK/ICC/indexed, JPX,
  JBIG2, CCITT are left as they are.
- **Identical objects merged** (`mergeIdentical`): streams by dict + content
  hash, Font/FontDescriptor/ExtGState dicts by their text, repeated until
  nothing merges (identical font files make identical descriptors make
  identical fonts); pages, annotations and outline items keep their identity.
- Unfiltered streams Flate-compressed with `CompressionStream('deflate')`
  (metadata excepted), thumbnails / alternates / PieceInfo dropped, optional
  tag removal, optional hidden-information removal (`removeHiddenInformation`
  from redaction), garbage collected, saved with object streams.
- Measured in the preview: three screenshots drawn small, 561 KB → 67 KB.

### Tabs

Opening a document while one is open puts it in a **new tab** instead of
replacing it (so there is nothing to save first). App keeps one document's
state as before; every other tab is a `TabSnap` of it — file, annotations,
undo stacks (`useEditHistory` `exportStacks`/`importStacks`), saved state,
Markdown being edited (put back through `recoveredMarkdown`), opened-doc and
recovery key, zoom, rotation, layout, page, edit mode, padlock choice and OCR
results. Switching snapshots the front tab and restores the other; its
document is **opened again** (pdf.js re-parses it — the price of not keeping
several documents loaded), and two things make that invisible:
- `usePdfDocument(file, knownPassword)` answers pdf.js's first password
  question with the one that opened that File before (`knownPasswords`, a
  WeakMap in memory, never stored);
- zoom, page and `useOcr().restore` are applied 200 ms after the document is
  back — after `useFitZoom`'s debounced fit, which would otherwise win.

Other details: an inactive tab's autosave entry is kept (`useAutosave`'s
`keep`), so a crash still offers it; the comment-import keys are per session
(a WeakMap keyed by `openedDoc`), so a tab coming back does not import its
comments twice; closing a tab with unsaved work asks (`UnsavedChangesDialog`
`reason="close"`; a tab behind is brought to the front first, where it can be
saved); closing the last tab returns to the start screen; the window's close
prompt counts every tab. The title bar shows tabs (name, ●, ×; middle-click
closes) once two are open. Ctrl+Tab / Ctrl+Shift+Tab move between them,
Ctrl+W or Ctrl+F4 closes. At most 20. Embed and private modes keep one document.

### Compare with another file

The rail's 비교 button (page documents) asks for an earlier version — PDF,
HWP, Word, PowerPoint or Markdown — and diffs its words against the open
document's (`services/textCompare.ts`, a port of PdfCraft's `crates/compare`:
common prefix/suffix set aside, stretches over 3,000 words split at patience
anchors, Myers on the rest; words compared in NFC). Words come with boxes in
viewport points (`services/compareWords.ts`: pdf.js items split into words by
character share, HWP runs, OCR words for a page without text); Word,
PowerPoint and Markdown are text only, so they can only be the earlier side.
The open document carries the marks (`CompareMarks` inside the rotated box:
added green, changed amber, a red bar where words were removed, beside the
next word), the list is `ComparePanel` (beside the document from `md`, over
it on a phone), and the report saves as UTF-8 text with a BOM so Notepad reads
Korean. The comparison belongs to the document it was made for and disappears
when another opens.

### Outline (bookmarks) tab

A PDF's outline is read once per document (`hooks/useOutline.ts` →
`services/pdfOutline.ts`): named destinations are looked up, explicit ones
resolved through `getPageIndex` (a bare number is taken as a 0-based index, as
some writers emit), so every entry has a page or is shown as plain text; a URL
entry opens externally. The page panel gets a **페이지 | 목차** tab pair only
when there is an outline, opens on 목차 for such a document (PdfCraft does the
same), and is 16 rem wide while showing it. `OutlineView`: top level open,
deeper closed; a filter that keeps every match's parents (PdfCraft's
bookmarks search); expand / collapse all; the entry the reader is in (last
one starting at or before the page) marked and kept in view. Clicking jumps to
the page's top — the destination's position on the page is not used yet. The
thumbnail list stays mounted (hidden) behind the outline. HWP and Word have no
outline here yet.

### Toolbar layout: a side rail and a thin title bar

Modelled on KakaoTalk's PC window at the reader's request. What used to be one
48 px bar with twenty controls, folded into two hamburger menus whenever the
window narrowed, is now:

- **Tool rail** (`ToolRail`, dark, 52 px, full height): the logo (the window's
  drag handle), then file (open, save, print, video) · view (page list,
  layout menu, rotate menu, fullscreen, notes) · tools (find, OCR menu,
  read aloud, eraser), with the edit switch and the padlock pinned at the end.
- **Edit rail** beside it while editing a page document: undo, redo, select,
  stamp, signature, watermark, delete — each with a caption, since those
  glyphs are not self-explanatory.
- **Title bar** (`TitleBar`, 32 px, `--wz-canvas`, the page background's
  colour): the name centred, page counter and zoom on the right, then the OS
  window buttons (`titleBarOverlay`, height 32, same colour, dark symbols).
  `.wz-titlebar` / `.wz-drag` are the drag regions; a class rather than
  `header`, since Markdown and mail have headers of their own.
- **Phones** (< 600 px, `useWide` in `ActionBar`; a desktop window snapped to half a small screen keeps the side rail): the same rails become
  bars along the bottom; the title bar stays.

Every control is one `RailItem` (`toolbar/rail.tsx`): label, icon, action or
`menu`, state. The rail, the phone's bottom bar and the "..." overflow all
draw that one list, so they cannot drift apart the way the expanded and
collapsed copies of the old bar did. Menus open as a `RailFlyout` (portalled
beside the button, kept on screen, closed by Escape or a click outside). When
the rail is too short, `itemsThatFit` (`railLayout.ts`) keeps what fits plus a
"..." button, and the rest go into its menu — the end of the list first,
which is what is reached for least. Save is a menu now (PDF first, Ctrl+S
still saves directly), so "Save as PDF" is in it for a PDF as well.

**Command palette (Ctrl+K, also Ctrl+Shift+P and the rail's prompt icon).**
`ActionBar` builds one flat `PaletteCommand` list from the same handlers and
conditions as the rail, its menus and the edit rail, so the palette never
offers what the rail would hide. Ranking (`commandSearch.ts`) is PdfCraft's
(`palette.rs`): substring position in the UI label, then the English label
(`tEnglish`, so "print" finds 인쇄), then keywords (+20) and the id (+50), then
the typed letters in order (100); commands that cannot run now sort last; 12
shown. Added for Korean: **초성 search** ("ㅇㅅ" → 인쇄). Typing in its input
never reaches the global letter shortcuts (they skip inputs).

`ActionBar` keeps its props and lays the chrome out around the document area
App gives it as `children`; floating bars moved with it (find and update
below the title bar, read-aloud and toasts above a phone's bottom bar).

Keyboard: `R` recognizes the page, `RR` the whole document, `S` reads aloud.
The single-press action is deliberately deferred by 350 ms so a second press can
override it — running the page immediately and then the document would recognize
the visible page twice. Letters are matched case-insensitively and never fire
with a modifier, so Ctrl+R and Ctrl+S keep their usual meanings. `S` sits above
the PDF-only guard in `useGlobalShortcuts`, because reading aloud works for
Markdown and mail as well.

### Volatile markup tools (pen & rectangle)

Drawing tools that are **display-only and not exported to PDF**. They live alongside permanent annotations in the same `annotations` array but are identified by `isVolatile(a)` (`type === 'pen' || type === 'rectangle'`).

**Keyboard shortcuts (work in both normal and fullscreen mode):**

| Key | Action |
|---|---|
| `1` | Toggle yellow freehand pen mode (`activeMode = 'pen'`) |
| `2` | Toggle red rectangle drag mode (`activeMode = 'rectangle'`) |
| `ESC` (first press) | Clear all markups + exit drawing mode (if any markups or drawing mode active) |
| `ESC` (second press) | Exit fullscreen (if in fullscreen with no markups) |
| `F5` / `Shift+F5` | Present from the first page / from the page in view (`fullscreenStartPage`) |
| `Home` | Jump to first page (fullscreen only) |
| `End` | Jump to last page (fullscreen only) |

**Visual constants (in `PdfPage.tsx`):**

| Constant | Value | Purpose |
|---|---|---|
| `PEN_COLOR` | `'#FFFF00'` | Yellow pen stroke color |
| `PEN_STROKE_WIDTH` | `14` | PDF points (~21px at zoom=1) |
| `PEN_OPACITY` | `0.4` | Semi-transparent overlay feel |
| `RECT_COLOR` | `'#FF0000'` | Red rectangle stroke color |
| `RECT_STROKE_WIDTH` | `2` | PDF points |

**How continuous drawing works:**
- `addAnnotation` for volatile types does **not** reset `activeMode` or `selectedId`, so the user stays in drawing mode for multiple strokes.
- `handleAnnotationAdd` in App.tsx early-returns for pen/rectangle, skipping the `pendingStamp` clear and `setActiveMode('select')` path.
- The in-progress stroke is shown as a 3rd preview `<Layer listening={false}>` inside the Stage.

**Reset button:** Appears in ActionBar (hidden in fullscreen). Calls `clearMarkups()` + resets `activeMode` to `null`.

**Clearing markups:**
- `clearMarkups()` in `useAnnotations` removes all pen/rectangle annotations and preserves non-volatile `selectedId`.
- App.tsx global ESC handler runs in **capture phase** with `stopImmediatePropagation()` to prevent FullscreenView's bubble-phase handler from seeing the event when markups are being cleared.

### Annotation types

```typescript
// src/types/annotation.ts
type AnnotationType = 'stamp' | 'signature' | 'watermark' | 'pen' | 'rectangle' | 'textEdit'
  | 'highlight' | 'underline' | 'strikeout' | 'note'   // comments — see "Comments"
type ActiveMode = 'select' | 'stamp' | 'signature' | 'watermark' | 'pen' | 'rectangle'
  | 'highlight' | 'underline' | 'strikeout' | 'note' | null

interface PenAnnotation extends BaseAnnotation {
  type: 'pen'
  points: number[]    // flat [x1,y1,x2,y2,...] in PDF points, page-local coords
  color: string       // '#FFFF00'
  strokeWidth: number // PDF points
  opacity: number     // 0–1
}

interface RectangleAnnotation extends BaseAnnotation {
  type: 'rectangle'
  color: string       // '#FF0000'
  strokeWidth: number // PDF points
}

const VOLATILE_TYPES: readonly AnnotationType[] = ['pen', 'rectangle']
function isVolatile(a: Annotation): boolean  // true for pen and rectangle
```

`remapAnnotations(mapping: Map<number, number>)` in `useAnnotations` — updates annotation page numbers after page CRUD. `allPages` watermarks are always preserved regardless of the mapping.

### Failures reach the user

Three save paths used to end in `console.error` and nothing else: the main
PDF export, and delete / insert-blank / reorder in the page panel. The reader
had picked a destination or watched the overlay finish, and silence read as
success. `useExporters` and `usePageOperations` now take an `onError` beside
`onResult`/`onSuccess`, and `App` routes both to the toast; the read-aloud
entry points catch and toast as well, and `file.arrayBuffer()` has a `.catch`
(a file rewritten after it was picked left `fileBytes` null and every later
save a silent no-op). `ErrorBoundary` takes a `resetKey` (the open file) so one
bad document no longer pins the reload screen for the next, and `main.tsx`
wraps `App` in one — a render error above the three view boundaries used to
unmount the root and leave a blank window.

**No `alert()` anywhere.** Export, print, page-insert, file-open and the page
panel's read error used to report through `alert()`, which blocks the window —
and in the embedded web viewer the page hosting it. Every failure goes to the
toast (`onError`), including a Markdown save that used to fail into the console
alone. `utils/errors.ts` `errorMessage(err)` is the one formatter.

### Start screen and recent documents

With nothing open the window shows `components/StartScreen.tsx`: a real
**파일 열기** button (the old screen was one grey line naming an "Open" button
that had no such label, with the whole area secretly clickable) and, in the
desktop app, the last eight documents. The list lives in the main process
(`electron/recentFiles.ts`, `recent:*` IPC) as `recent-files.json` in
userData — **paths and times only**, never anything from inside a document,
and only absolute paths to formats the app opens. Opening one goes through
`openPath`, the same route as a double-clicked file, so it passes `read-file`'s
full validation; one that can no longer be opened drops off the list. Paths
come from the OS (`open-file`) or, for picked and dropped files, from
`webUtils.getPathForFile` in the preload — the renderer has no `File.path`.
Note the dev and packaged builds share the userData folder of the installed
app, so testing adds to the real list.

**Launched with a document, the start screen never shows.** The path of a
double-clicked file can only be sent once the page has loaded, and the file is
read after that, so the start screen used to flash up first (measured over CDP
on the installed 1.21.0: start screen at 233 ms, "opening" at 283 ms). The main
process now knows before creating the window and loads `app.html?open=1`;
`App` shows "opening…" in its place until the open settles, falls back to the
start screen if it fails, and gives up after `OPENING_AT_LAUNCH_DEADLINE_MS`.
`nothingOpen` also requires `!file`, which closes the one render between
picking a file and its loader reporting in. A viewer exe's embedded PDF still
takes the old path — it is only known after reading the exe's tail.

**The "opening…" animation** (`LoadingIndicator` → `components/MobiusLoader.tsx`)
is a **round glossy tube in the shape of ∞** (the endless loop of a Möbius
band) at the centre, an aura of flowing light round it, and a ring of light
threaded on the tube travelling along it, asked for in 1.29.5 after a
reference of a glowing particle orb. It took five rounds with the reader;
what each taught: a textbook Möbius strip read as two loops (lines only) and
as a tilted dish (solid); an ∞ ribbon with the half twist at the crossing read
as Möbius, and a flattened tube made it solid — but the reader then found the
twist unnecessary (the endless ∞ tube says it), the squarish loops of a
lemniscate of Gerono and the flat tube's sharp sides too angular ("looks like
a company logo"), and white lines along the sides too much. Now: lemniscate
of Bernoulli (rounder loops), a circular cross-section, no twist, no edge
lines; then "plumper and cuter": radius 0.23 (loops 1.6x Bernoulli's height
so the holes stay open), a broad soft highlight, a 4 % breathing swell. The
two passes at the crossing are held apart in depth (DEPTH > R, or they meet)
so the tube goes over and under itself; 24 quads round it, since a plump tube
shows its facets below that. Plain canvas 2D with its own perspective projection
(a 3D library would sit on the startup path for a spinner): far side culled,
the rest painted back to front with the ring's segments, so the ring passes
behind the tube. Each quad is **one opaque fill** with highlight and rim light
mixed in — as separate additive fills, neighbouring quads' antialiased
borders took the light twice and the tube showed a grid. ~3-4 ms a frame at
2x, drawn at 30 fps. Nothing is drawn behind it: the dark lens the light
theme had read as a grey disc round the loader, and without it the tube
and wisps still show on a pale page. One still frame for
`prefers-reduced-motion`.

**The look is opaque pastel, nothing round it** (after 1.29.14: "칙칙하다,
좀 더 깔끔하게"). The navy tube (shaded side at 14 % lightness), the additive
aura, four wisps, flare and sparks, and the canvas at 50 % opacity summed to a
purple-grey haze on the pale page. Now: periwinkle-to-lavender with a 60 %
lightness floor (half-Lambert), a white highlight mixed into each quad, a
white ring with a periwinkle edge, a mint tint fading behind it; no `lighter`
compositing anywhere, full opacity, same on both themes. Three looks were
drawn side by side in Chromium on #e6e7ea and #2a2c31 before choosing; the
vivid "candy" and neon "aurora" were the ones not taken.

**It is drawn by a worker** (1.29.6; `services/mobiusDraw.ts` the drawing,
`services/mobiusWorker.ts` the loop, on an OffscreenCanvas from
`transferControlToOffscreen`; the page draws it only where that is missing).
Opening a big file is main-thread work — a 221 MB PSV held the thread ~6 s —
and the reader saw the loader appear, vanish, and "불러오는 중…" sit alone for
the rest. Verified in Electron: the worker drew 75 frames while the page's
main thread was blocked for 3 s. Two more things it needed:
- **A paint before the work.** SheetView mounted its loader and began parsing
  in the same task, so the canvas was never painted at all and the worker's
  frames had nowhere to show. A view about to block waits for `loaderShown()`
  (`services/loaderSignal.ts`: the worker's first frame plus one painted
  frame, 500 ms at most — rAF never fires in a hidden window); SheetView does
  for files over 4 MB.
- **One clock.** The app's "여는 중…" and the view's "불러오는 중…" are two
  loaders; each starts from `EPOCH` (module load), so the second carries on
  the first's motion instead of starting over. The Office views' Suspense
  fallback is a loader too — it was `null`, an empty page while their chunk
  loaded.
`Page.captureScreenshot` and `PrintWindow` both fail or show stale content
while the main thread is blocked, so neither proves the animation moved; the
worker's `frames()` count does.

The logo and tagline belong to the start screen only; every open document
(PDF, Markdown, mail) shows its own name instead, and the edit switch is hidden
with nothing to edit. Small grey text in the chrome is `gray-400` at 11 px or
more: `gray-500` on the `gray-900` bar is ~3.7:1, under the 4.5:1 small text
needs.

### Unsaved changes and undo

Two ways work used to disappear without a word: opening another document
dropped stamps, signatures, page edits and Markdown edits, and nothing could be
taken back — a stray stamp or a deleted page stayed that way.

**Undo / redo** (`hooks/useEditHistory.ts`) keeps whole snapshots of
`{ annotations, file }` rather than inverse operations. Both are immutable, so a
snapshot is two references, and one mechanism covers every change: a page edit
replaces `file` with the edited bytes, so restoring the old `file` undoes it (the
document reloads). App wraps `addAnnotation` / `updateAnnotation` /
`removeAnnotation` / `clearMarkups` and the page-op result to `recordEdit()`
first. Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z (not in a text field, not presenting) and
two buttons at the start of the editing row; page documents only — a Markdown
edit is in a textarea with its own undo. Page delete no longer asks "are you
sure?"; it says afterwards that Ctrl+Z brings the pages back.

**Unsaved** is a comparison, not a flag: `savedState` holds the `file` and the
lasting (non-volatile) annotation array as last opened or saved, and anything
else is unsaved — so undoing back to the saved state reads as clean again. A
PDF save marks it (`useExporters` `onPdfSaved`), Markdown reports through
`onDirtyChange`. While unsaved: an amber ● before the file name and in the
window title; opening another document asks **저장 / 저장 안 함 / 취소**
(`UnsavedChangesDialog`; "save" runs the real save and only goes on once the
file is written); and closing the window is held by `beforeunload`, which
Electron turns into `will-prevent-unload` — the main process asks there,
because Electron shows no prompt of its own.

Two bugs this closed: a new document inherited the previous one's annotations
(`openDocument` now clears them), and saving in the Markdown editor re-keyed
the draft so the editor fell back to the file as opened — the edits vanished
from the screen the moment they were saved (`savedCopy` now records what is on
disk separately).

### Autosave and crash recovery (desktop)

Unsaved work used to be lost to a crash, a power cut or a killed process.
`hooks/useAutosave.ts` hands the open document's state to the main process
every 15 s while it is unsaved (`electron/recovery.ts`, `recovery:*` IPC,
`userData/recovery/<key>.bin` + `<key>.json`): the document's bytes once per
version of `file` (a page edit is a new version; `modified` marks it), and the
lasting annotations or the Markdown being edited whenever they change
(compared by identity — annotations are immutable). Saving, undoing back to
the saved state or opening another document removes the entry; a normal quit
removes this process's entries (`will-quit`). At start `recovery:list` offers
what is left (`RecoveryDialog`); recovering reopens the bytes at the old path,
restores the annotations, keeps the doc unsaved (`savedState.file = null` for
edited pages; `MarkdownView` `recoveredText` for Markdown) and re-claims the
entry for this pid at once, or a quit before the next autosave would offer it
again.

Taken from PdfCraft's recovery store (Apache-2.0/MIT) — bytes before metadata,
both written atomically (temp file + rename); each entry names its writer so
a second running copy neither offers nor deletes the first one's live
autosaves. PdfCraft holds a locked file for that; Node has no file locks, so
the writer's pid is checked for being alive. Saving the state, not a
re-exported PDF, keeps annotations editable after recovery and costs no
export. **Never written:** encrypted documents (contents would sit on disk in
the clear), ranged documents (> 500 MB, view-only) and files over 200 MB. An
image collection goes through `imageSetRecovery.ts`: pictures on disk by path,
edited or picked ones by their bytes, plus the list as last saved, so Ctrl+S
after a recovery still saves the edited picture. `modified` is measured against
the *saved* file, not the opened one, or a second crash brought a recovered
document back as if it had been saved.
Verified in the packaged build: stamp → autosave → `taskkill /F` → restart →
prompt → recover → the stamp is back and the title shows ●.

### Toast notifications

`src/components/Toast.tsx` — fixed bottom-center notification:
- Auto-dismisses after `duration` ms (default 2500ms)
- `role="status"` + `aria-live="polite"` for accessibility
- Rendered with a unique `key={toast.id}` in App.tsx so each new toast resets the timer even for identical messages
- Triggered by `showToast(message)` helper in App.tsx after successful export operations

### Export

**Three saves apply to every format**, in the same split button (main click =
PDF, `Ctrl+S`): **원본 파일 저장** (the file itself — `handleSaveOriginal`, or
Markdown's own save, which writes the editor text), **PDF로 저장** (pages:
`exportPdf`/`exportHwpToPdf`; Word, PowerPoint, sheets: the view's `PdfJob`;
Markdown, mail: `documentToPdf`), and **EXE로 내보내기**. The rest are page
documents only. `utils/docFileName.ts` gives a name without an extension (a
document opened from a URL) the one its bytes call for. All operate on
`fileBytes` (not the rendered canvas) and show a toast on success.

| Format | Service | Notes |
|---|---|---|
| PDF (annotated) | `src/services/pdfExporter.ts` | Embeds stamp/signature/watermark using **pdf-lib**; pen/rectangle are volatile and **not** exported |
| PDF (password) | `src/services/pdfExporter.ts` | Same output, encrypted or decrypted. Not a menu item — it is the toolbar padlock; see "Encrypted documents" |
| Booklet ("책자 형태로 저장") | `src/services/spreadExporter.ts` | The two-page view as a PDF, one sheet per row — see below |
| HTML viewer | `src/services/htmlExporter.ts` | Self-contained file: PDF encoded as base64, decoded to a Blob URL at runtime |
| Images (ZIP) | `src/services/imageExporter.ts` | Each page rendered to PNG at 2× scale via pdfjs; bundled with **JSZip** |
| Viewer EXE | `electron/main.ts` `export-exe` IPC | Self-clone of the portable exe with the **document itself** appended under its name — see "Viewer EXE feature" for which file that is |

**책자 형태로 저장 (save as booklet)** — asked for because the two-page view
is exactly the layout a booklet is printed from. Each row of the view
(`buildSpreads`) becomes one sheet: two ordinary pages side by side, a wide page
(A3 landscape among A4) on a sheet of its own, and a page left without a partner
— before a wide page, or the last of an odd count — on the left half with the
right half blank. The two-page view shows that blank page too (`SpreadView`,
`data-spread-blank`), so the screen is the booklet. Decisions behind it:
- **One sheet size for the whole file** (two median pages wide, i.e. A3
  landscape for A4), because a booklet is printed and bound on one paper size.
  Pages are fitted to their half or sheet, so an A4-landscape wide page is
  scaled up to fill an A3 sheet.
- **Pages are copied, not rasterised** (`embedPages`), from what "PDF 저장"
  would write (`savedPdf` in `useExporters`) — annotations and OCR text come
  along and the text stays selectable. Link annotations, form fields and
  bookmarks do not. The padlock's password goes on last.
- `embedPage` uses the MediaBox and ignores /Rotate, while pdfjs shows the
  CropBox turned by /Rotate. The exporter embeds by CropBox and turns the form
  itself (`drawRotated`); `spreadExporter.test.ts` reads the result back with
  pdfjs and checks a /Rotate 90 page's corner lands where the viewer puts it.
- It writes another file, so it never marks the document saved.

HTML export refuses PDFs over `HTML_EXPORT_MAX_BYTES` (300 MB): the page decodes its payload with one `atob`, and a JS string tops out at base64 of ~400 MB. It is built from Blob parts (base64 in 768 KB pieces), not four whole-file string copies.

**OCR text is kept on save.** Recognition lives only in memory (`useOcr`), so a
scanned PDF used to come back out of "PDF 저장" as the same image-only file it
went in as. `placeOcrWords` (`services/ocrTextLayer.ts`) turns each recognized
box into an invisible run in PDF user space and `exportPdf` writes it, sized to
the measured width like the HWP text layer (`drawInvisibleRuns`). Two things it
gets right:
- Boxes are converted through the page's own pdfjs viewport
  (`convertToPdfPoint`), not by flipping y: scanners often write `/Rotate` and
  MediaBoxes that do not start at 0,0. A rotated page is covered by the test.
- Pages that already have text are skipped, or every search hit and copy would
  come out twice.
Images and HWP go through `exportHwpToPdf`, which uses OCR words where the
source has no text of its own. Verified in the packaged app: a 2-page scan, `RR`,
Save → pdfjs reads back all six recognized lines on the right pages.

### Korean text in saved PDFs — fontkit v2, not `@pdf-lib/fontkit`

Every save that embeds Noto Sans KR (a Korean watermark or text edit, HWP/image
→ PDF with its text layer, OCR text) **failed from the switch to
`@cantoo/pdf-lib` until 1.19.2** with `Cannot read properties of undefined
(reading 'pos')` — reproduced in the installed 1.19.1 on a real HWP. The fork
serializes a subset with `subset.encode()` whenever that method exists,
assuming fontkit v2's zero-argument form; `@pdf-lib/fontkit` has an internal
`encode(stream)`.

Routing around that exposed an older bug: `@pdf-lib/fontkit`'s CFF subsetter
writes a broken font program for Noto Sans KR. Text still extracts, but glyphs
paint blank — "대외비 계약서" rendered as "대외비" and a gap, with upstream
pdf-lib too. pdfjs says so while parsing (`Out of bounds subrIndex for
callsubr`), and `pdfExporter.ocr.test.ts` asserts zero such warnings. `fontkit`
v2 (what the fork is built against) renders every glyph, ~32 KB per file, and
its lazy chunk is 348 KB against the old 711 KB. `mcp/` had the same glyph bug
on upstream pdf-lib and now runs the same pair (`@cantoo/pdf-lib` + `fontkit`
v2); `mcp/src/tools.korean.test.ts` holds it.

**Capture pdfjs warnings with a spy around the whole read.** Both tests once
passed against a broken font: vitest swaps `console` per test, so a wrapper
installed at module load never saw anything, and pdfjs parses a font on first
use — `getTextContent()` already counts — so a spy around only
`getOperatorList()` is too late. `pdfjsWarnings()` in each test does it right.

### Encrypted documents

Three separate acts, and it is worth keeping them apart: **opening** one,
**taking the password off**, and **putting one on**.

**Opening.** An encrypted PDF is not a failure, it is a question. `getDocument`
exposes it as `task.onPassword(updatePassword, reason)`; without a handler pdfjs
rejects with "No password given", which the viewer showed as an error with no
way to answer. `usePdfDocument` now asks (`PasswordPrompt`), and re-asks when
`reason === 2` (INCORRECT_PASSWORD) saying so, rather than looking as though the
click did nothing.

**The password has to travel further than the prompt.** pdfjs decrypts for
*display*; every save path hands the **raw file** to pdf-lib, which needs the key
of its own. So the answer that worked is kept for the life of the document
(`documentPassword`, memory only, never persisted) and flows to `useExporters`,
`usePageOperations` and the page-selection save. Without it, opening an encrypted
document appeared to work and then every save failed.

**Removing a password is saving without one.** Open with the password, save
without → the file is unlocked. That is why `PdfSaveOptions` has two distinct
fields (`sourcePassword` opens, `password` locks) rather than one.

**Both live on one padlock button**, and that button does not save. It sets
what the *next* save will do — `savePassword`, a string to lock with or null to
leave unlocked — and `PDF 저장` carries it out, so the export menu keeps the
three formats it always had. Making the click save as well was tried and is
worse: one press then meant both "put a password on this" and "write a file
now", with no way to change your mind about the first without doing the second.

The glyph reports that intent — closed and amber when the save will lock the
file — and the saved name records what happened: `_locked`, `_unlocked`,
`_annotated`. The default for a document that arrived encrypted is to **stay**
encrypted; saving it must not quietly strip the password off. That default is
derived during render from `{ from, value }` keyed to `documentPassword`, the
same trick the Markdown edit buffer uses, so opening another file reseeds it
without an effect that sets state after render.

**pdf-lib cannot encrypt, so the renderer runs `@cantoo/pdf-lib`** — a
maintained fork of the same library, API-compatible for the five symbols we use
(`PDFDocument`, `PDFFont`, `StandardFonts`, `rgb`, `degrees`). Shipping both was
never an option: pdf-lib is the 420 KB `es-*` chunk plus 711 KB of fontkit, and a
second copy would have doubled it. The fork costs +210 KB raw (+87 KB gzip) on
that chunk and **nothing at startup** — it is only in lazy export/page-op chunks.
`mcp/` is a separate package with its own lockfile and no encryption feature; it
moved to the fork too, but for its fontkit v2 support (see "Korean text in saved
PDFs"), not for encryption. AES-256 is the library default and is what we use;
the owner password is set to the same value as the user password, because an
empty owner password lets any tool re-save without restrictions — "encrypted"
would then be true only until the first round trip.

**`services/pdfLoad.ts` exists for one bug, and the comment there is the
warning.** The library parses the source's cross-reference stream as an opaque
`PDFInvalidObject` and copies its **raw bytes** into the new file — bytes that
still read `/Encrypt 17 0 R`, pointing at an object that is no longer written.
pdfjs and pypdf ignore it, so the file opens everywhere; pdf-lib re-parses that
stale dictionary as a trailer and refuses the document as encrypted. The effect
was that a file this app had just unlocked could no longer be page-edited by this
app. `loadPdfForWriting` drops it. Two traps in finding it: the object's
`toString()` is only a placeholder (`PDFInvalidObject(310 bytes)`), so it must be
identified from its bytes, and `context.trailerInfo.Encrypt` is already clean —
looking there says nothing. Only files encrypted by this same library carry the
leftover; PDFs locked by other tools round-trip clean either way. Per the
never-patch-a-dependency rule this lives in our wrapper, not in `node_modules`.

**Page operations refuse rather than corrupt.** If the password is not known,
`loadForEditing` turns pdf-lib's developer-facing English error into a sentence a
reader can act on. It deliberately does **not** follow that error's own advice:
`ignoreEncryption: true` parses the document but leaves the content streams
encrypted, so the output would have the right page count and unreadable
contents — worse than failing.

### Large documents (over 500 MB)

A 1.38 GB PDF used to fail at the door with `File must be between 1 byte and
500MB`: `read-file` copies the whole file into the renderer, and that cap exists
for a reason. Such a file is now **paged in by byte range** instead
(`services/documentSource.ts`):

- `App` asks `statFile` first. At or under `EAGER_DOCUMENT_MAX_BYTES` nothing
  changes. Over it, the document is a `RangedFile` (`pathFile`) whose
  `readRange` goes through `read-file-range`.
- `usePdfDocument` reads the first 1 MiB, checks it is a PDF, and hands pdfjs a
  `PDFDataRangeTransport` with `disableAutoFetch` and `disableStream` — without
  those pdfjs goes on to fetch the entire file in the background, which is
  exactly the copy we are avoiding. Only PDFs: every other format needs its
  bytes whole, so a large HWP/image says so (`doc.tooLargeToOpen`).
- pdfjs merges adjacent missing chunks into one request with no upper bound, so
  a page with one big stream (a full-page scan) can ask for more than the 64 MB
  one `read-file-range` call may carry. `pathFile.readRange` splits such a
  request into ≤64 MB calls and reassembles it.
- **View-only.** Every save path works from `fileBytes`, which a ranged document
  never has. `bytesUnavailable` tells `useExporters`, `usePageOperations` and
  the page-selection save to say why — *before* the save picker opens — and a
  toast says it once on open. Silence would read as a broken button.

Measured on that 1.38 GB, 223-page file in the app: open 8 s to first paint,
pages 100 and 223 rendered in ~1.8 s each, whole-app working set 778 → 904 MB.

**The ceiling is ~2 GB, and it is Chromium's, not ours.** pdfjs's
`ChunkedStream` reserves `new Uint8Array(fileLength)` up front. It is only
address space (the working set does not move), but it must be one ArrayBuffer,
and in an Electron 44 renderer 1.99 GiB allocates while 2 GiB − 1 fails. Hence
`MAX_RANGED_DOCUMENT_BYTES` refuses above 2 GiB − 64 MiB with a size in the
message, rather than pdfjs dying inside its worker. Lifting it would mean a
different loader, not a bigger constant.

### Private mode (web build)

`?embed` only hides buttons; whoever sees the page can edit its address.
Private mode is the version that holds: a deployment places `private.json`
next to `app.html` (`services/privateMode.ts` has the format), the page embeds
`app.html?doc=<id>`, and only the listed documents open — view only, printing
off unless `"print": true`. Decisions behind it:
- **A file on the server, not a URL switch**, so the person it limits cannot
  remove it. Read on every start with `cache: 'no-store'`; never in Electron.
- **Absent vs broken.** 404 / 403 / 410 and an HTML answer (a server that
  returns the app for every path — Vite dev does) mean "no private mode"; any
  other failure (5xx, bad JSON, no documents) is `error` and the viewer stays
  **closed**. A deployment that meant to be private must never fall open.
- **Locked while pending.** Until the file has answered, `locked` is already
  true, so a drop in that moment cannot slip through, and `useOpenUrl`'s
  `?url=` auto-open waits for `autoOpen`.
- **One choke point.** `loadPdfFile` refuses everything while locked (picked
  or dropped files, `?url=`, mail attachments); the designated document goes
  through `openDocument` directly. The rest is chrome: `chromeless` (embed or
  locked) hides open/save/edit/password and the page panel's 선택 저장, and
  Ctrl+S saves nothing — which also fixed Office documents being savable with
  Ctrl+S in plain embed mode. **Shortcuts** get `readOnly`
  (`useGlobalShortcuts`): Ctrl+S and Ctrl+O are swallowed, not left to the
  browser — its "save page as" and "open file" are the very save and open
  this mode forbids — and undo/redo, stamp copy/cut/paste, F2 and the 1/2
  markup tools do nothing; viewing keys and Ctrl+C on text stay. No print
  button, Ctrl+P swallowed, and
  `data-wz-no-print` blanks the browser's own print; no context menu on pages;
  mail attachments neither open nor download.
- **Not access control**, and the docs say so: the browser downloads the file
  to show it. `public/private.json` is gitignored so a test config can never
  ship in the Pages build.
- **The config is looked up next to the page (`location`), not its
  `<base>`.** Identical on an ordinary deployment; it is what lets the Pages
  site run a live demo: `scripts/build-private-demo.cjs` (pages.yml only)
  writes `private-demo/app.html` — app.html with `<base href="../">`, so every
  asset, wasm, font and cmap still comes from the parent — and its own
  `private-demo/private.json`. The rest of the site stays a full viewer.
- **The example ships in every build**: `public/private.example.json` lands
  next to `app.html` and works once copied to `private.json` (a test parses
  it, `_readme` key included — unknown keys are ignored). Its name keeps it
  inert where it is.
- **Deploying must not undo it.** `deploy.example.bat` used to clear the
  server folder except the installer, which deleted the operator's
  `private.json` on every deploy — and an absent config means the full viewer.
  It now skips `private.json` when clearing and deletes `dist\private.json`
  before uploading, so a local test config can never replace the server's.

### Saving a selection of pages

Right-clicking the page panel offers "선택 저장", writing the selected pages as a
new PDF (`extractPages`). It works in **viewer mode too**: extraction produces a
separate file and never touches the open document, so it has nothing to do with
edit permission — the `readOnly` guard on it was only an accident of where the
menu was first added. Everything else `readOnly` covers (the add/delete toolbar,
drag-reorder, the Delete key) stays gated. Three details:

- `copySelectedPages` cuts /P and link destinations first. Plain `copyPages`
  follows them: two selected pages came out with five page objects in the file,
  unselected ones included, readable to anyone who looked.
- `copyPages` is called **once** with every wanted page. Calling it per page
  copies shared resources (fonts, images) again each time and the output grows
  several-fold.
- The menu closes on scroll, and that listener is scoped to the thumbnail list —
  a `window` capture-phase scroll listener closed it instantly, because clicking
  a thumbnail scrolls the document pane.

- The extract is written unencrypted even from a locked source; the padlock
  arms `PDF 저장`, not this.

`utils/pageSuffix.ts` names the file: `_p3`, `_p3-5` for a run, `_4p` for a
scattered selection — never a range that would claim pages it does not contain.

### Viewer EXE feature

**What it carries (1.25.2): the document itself, in any format** — a deck
opens as a deck (slideshow, notes, read-aloud), a HWP as a HWP, Markdown, mail
and sheets as themselves, and a locked PDF still asks for its password. Up to
1.25.1 it always carried a PDF: HWP and images were converted, Office and the
reflowing formats had no EXE at all, and a PDF went in *without* its stamps
(`viewerPdfBytes` returned the original bytes). One exception, decided with the
user (`exeDocument` in `useExporters`): when there is something on a page
document that "PDF 저장" would keep and the original lacks — a lasting
annotation, OCR text (PDF and images; a HWP has its own), or a password put on
or taken off with the padlock — it carries that PDF instead, so the recipient
sees what the sender saw.

Verified end to end in a packaged portable: each of pptx, hwpx, md, eml and a
password-locked PDF exported through the real menu and the native save dialog,
then each exe run — title and content were the original format (29 slides, the
HWPX pages, the Markdown heading, the mail subject; the PDF asked for its
password and opened with it).

The document can be exported as a standalone viewer exe in **both** the
portable run and the NSIS-installed app. The trick: a portable SFX template
is required as the base — and since 1.24.0 the installer no longer ships one.

`electron/main.ts` exposes `findViewerTemplate()` which resolves the template path:

1. **Portable run:** `process.env.PORTABLE_EXECUTABLE_FILE` is set by electron-builder
   and points to the running SFX itself. Use that.
2. **NSIS-installed run:** a verified copy in `userData/viewer-template/`. The
   first time, `obtainViewerTemplate` asks (native dialog: download ~120 MB /
   choose the file / cancel), then downloads `WZ_Reader_<version>.exe` from this
   version's GitHub release (`electron/viewerTemplate.ts`, the same pinned,
   re-vetted-per-redirect request as the TTS weights) — or adopts a file the
   reader picks, for a machine without internet. Either is kept only if it
   matches `resources/viewer-template.json`, which `scripts/afterPack.cjs`
   writes from the very portable the release uploads (size + SHA-512), so the
   expected hash comes from the installed app, never from the network.
   Progress goes to the taskbar and to toasts (`viewer-template:progress`).
   A `resources/viewer-template.exe` an update from ≤1.23.0 left behind is
   ignored on purpose — it would be the old version's portable.
3. **Dev mode:** none exists; `export-exe` IPC returns an error explaining the user must build first.

**Why it is not bundled any more:** the bundled portable was ~136 MB of a
~289 MB installer, for a feature most installs never use — and, changing with
every release, it also made each automatic update download it again.

**Testing the dialog over CDP:** call it through the UI (a real click on the
export menu's EXE item). Invoking `window.electronAPI.exportExe` from
`Runtime.evaluate` left the handler pending with no dialog — on 1.23.0 as well
— so that path proves nothing either way. A dev or local build can never
complete a download: its portable's hash differs from the released one, and the
mismatch is refused (verified: "does not match this version", nothing kept).

Export pipeline (regardless of source):

1. `findViewerTemplate()` resolves the template path.
2. The handler appends the document and a V02 trailer
   (`electron/embeddedDocument.ts`): `[document] [name UTF-8] [name length
   UInt16LE] [size UInt32LE] [WZPDF_VIEWER_V02]`. The name matters: Markdown,
   mail and CSV have no signature, so it is what tells the loader what they are.
3. On startup, `extractEmbeddedDocument()` checks `PORTABLE_EXECUTABLE_FILE` (the
   resulting EXE always runs as a portable SFX), reads the 22-byte trailer, then
   only the document and its name. V01 (PDF only) is still read.
4. What comes out is held to the rules for opening a file — an extension the app
   opens, the format's signature, the size cap — since anyone can append bytes to
   an exe. It goes to the renderer on `open-embedded-document` with its name.

The template is always this same version (the running portable, or this
version's release asset), so the format can change between releases without a
compatibility problem.

### Why pages look softer than a browser's PDF viewer

Almost all of the gap is **display size, not rendering**. `useFitZoom` fits the
whole page so a one-page document does not open with a scrollbar (an explicit
product decision); a browser's PDF viewer fits the *width*. In a default window
that is an A4 at ~74 DPI versus ~150 — and at 74 DPI a Korean glyph stroke is
thinner than a pixel, so it can never rasterise as solid black no matter which
engine draws it. Measured on the packaged build, same document and window:

| | page width | pixels reaching near-black |
|---|---|---|
| fit page (default) | 609 px | 0.045 % |
| fit width (toolbar button) | 1561 px | 0.103 % |

Hence the fit-width button rather than a changed default.

Two things that are **not** the cause, both checked rather than assumed:
- The composite is already dpr-correct (canvas 609×862 for a 488×690 CSS box at
  dpr 1.25).
- The raster is quantised up to 1/4 (`Math.ceil(scale * 4) / 4`), so it is drawn
  ~1.2x larger than the screen box and downscaled. Removing that overshoot — the
  obvious "stop resampling" fix — made text measurably **worse** (near-black
  pixels 0.05 % → 0.03 %): the mild supersample is helping, not hurting. Do not
  "fix" it again without measuring first.

### Diagnosing the intermittent slow open

`src/services/openPerf.ts` marks four points of the document-open path —
`bytes`, `engine`, `document`, `first-page` — always, at negligible cost. They
exist because of a stall seen once in twenty launches where the shell painted on
time (FCP 667 ms, indistinguishable from a fast run) and the first page took
4441 ms instead of ~720 ms. It is therefore in the open path, not startup, and
it has not been reproducible on demand (25 profiled launches, max 992 ms).

Read them with `performance.getEntriesByType('mark')`, or run with `?perf` for a
one-line console summary. Whatever the cause turns out to be, the marks say
which of the four stages to look at instead of starting from a wall-clock total.

### Opening speed: where it went, and why not Rust (Jan 2027)

Asked whether the desktop app should have its TypeScript converted to Rust or
C++. Measured first: drawing is Chromium's, HWP is already Rust, and a CSV
index took 0.2 s in Rust against 0.3 s in plain JavaScript — the time was in
how the work was done. What changed, on a 1,000,000 x 8 CP949 CSV (77 MB),
visible window, app start to sheet: 4.0 → 2.2 s.
- **A covered or minimised window gets no processor time.** Chromium puts its
  renderer at Idle priority; on a busy PC (50-90 %) an HWP was not open after
  30 s and a 60,000-row xlsx took 16.5 s. `holdFullSpeed()`
  (`services/backgroundWork.ts`, counted, released 3 s late) keeps it at Normal
  while a `LoadingIndicator` is up, a path is being read, or a video is made:
  1.9 s and 3.1 s. A window launched with a document starts that way
  (`backgroundThrottling: !opening`). So are OCR, saves and
  exports, print previews, page edits, size reduction, redaction, signing,
  find and compare (`useFullSpeed` in App takes their busy flags). Minimised,
  on a busy PC: OCR of 6 scanned pages had not finished one in 65 s, now 5, as
  in a visible window; a 74-page HWP to PDF was not done in 50 s, now 15 s.
  **When timing the app, check the screen is not locked and the window not
  covered**, or this is what is measured; a CPU profiler on the workers also
  slowed a 0.2 s open to 36 s.
- `services/csvRows.ts` replaces hucre's `parseCsv` in the viewer: cells are
  slices, not built a character at a time. Same rows for 60,000 random texts.
- `decodeText` decodes CP949 over 1 MB through a table made from the browser's
  decoder (Chromium's own: 1,457 ms for 77 MB, ours 293); anything the table
  lacks goes back to the browser. Node before 24.23 knows only EUC-KR there.
- HWP: the page is drawn before its text is read, and the engine starts loading
  while the file is read. Small (within the noise of four runs each).
  **~700 ms of a first HWP open is compiling the engine** (991 ms cold, ~270
  warm). Chromium does not keep compiled wasm for `app://`; served from an
  intercepted https address it was written but never reused, 27 MB more on every
  launch. Eager compilation only moves the time.

### Startup cost (measured, not guessed)

Measured end to end on the packaged build over CDP (spawn → the app on screen):
Chromium up ~0.16 s, `loadURL` issued at ~0.15 s, every critical asset fetched
by ~0.19 s, React mounted ~0.23 s. There is no meaningful download cost — the
whole critical path is 271 KB read from a local asar.

**Do not profile this by staring at the window.** The two facts that matter were
both invisible from the outside and only showed up in a CDP trace: the bytes
arrive in 190 ms, and the blank window afterwards is main-thread blocking, not
loading.

- **`app.html` ships an inline first-paint shell** (48 px gray-900 bar over the
  window's own background). Until the bundle runs, `#root` is empty, and the
  window used to sit as a dark void for however long that took. `createRoot()`
  clears the shell on mount, so there is no flash.
- **`app.asar` must stay small.** electron-builder ships production
  `node_modules` by default, but nothing needs them at runtime — Vite bundles
  every renderer dependency into `dist/`, and the main process imports only
  `electron` plus Node built-ins. Shipping them anyway put ~237 MB of exact
  duplicates in the asar (3106 of 3182 entries). Windows opens `app.asar` on
  every launch, so that file is what an AV scan or a cold page-in must get
  through first. `electron-builder.json5` therefore excludes `node_modules` and
  `asarUnpack`s the lazily-read binaries (OCR models, wasm, OCR chunks):
  **363 MB → 12.7 MB.**

- **Never touch `localStorage` on the startup path.** On the packaged app's
  custom `app://` origin the **first** `localStorage` access blocks the
  renderer's main thread for **~6 seconds** while Chromium initialises DOM
  Storage for a non-http scheme. Every later access is 0 ms, and it is specific
  to that one API: on the same origin `sessionStorage` costs 15 ms and
  `indexedDB.open` 37 ms. The landmine is still there — `localStorage.getItem`
  in the shipped app still measures ~5.9 s — our code simply no longer steps
  on it.

  This shipped for a long time. `src/i18n/index.ts` computed `LANG` during
  module evaluation, and that read `localStorage`, so the freeze landed *before
  the first paint*: the window sat empty for six seconds on every launch,
  showing neither the app nor app.html's own boot shell. Deferring the read
  would not have helped — the cost is in the first access whenever it happens,
  so it would only have moved the freeze into a moment the user is interacting.
  `canPersistOverride()` now keeps non-http origins off storage entirely.

  Symptom to recognise: a fixed, suspiciously round delay that is identical
  across runs and unaffected by `--no-sandbox`, `--disable-gpu`, Electron
  version or a warm file cache, with all sub-resources already `loadingFinished`
  long before `DOMContentLoaded`. That shape means blocking work on the main
  thread, and `Profiler.start`/`stop` across the gap names the function.

- **The portable exe pays ~5.2 s before any of our code runs**, self-extracting
  its ~114 MB SFX payload to `%TEMP%` on every launch. Nothing in the app can
  shorten or paint during that window — no process exists yet. The NSIS-installed
  build does not pay it, which is why the installer is the recommended download.

When profiling the packaged app, disable Chromium's background throttling
(`--disable-background-timer-throttling --disable-renderer-backgrounding
--disable-backgrounding-occluded-windows`) or an unfocused window will report
document loads 10× slower than they are — that artefact cost a whole debugging
session once.

### The name: WZ Reader (WZ PDF until 1.25.0)

Renamed once it opened far more than PDF. **Only what a reader sees changed**:
window title, logo, shortcuts and "Apps & features" (`productName`,
`shortcutName`), installer and portable file names (`WZ_Reader_Setup_<v>.exe`,
`WZ_Reader_<v>.exe`), help pages, landing page, MCP descriptions. What
installed copies depend on stayed, deliberately:
- **`appId` `com.wz.pdfeditor`** — the NSIS installer finds the existing
  install (and its folder) through it, so an update lands in place; a new
  appId would install a second copy beside the first.
- **The exe is still `WZ PDF.exe`** (`executableName`). Users' MCP client
  configs, the console launchers (`AppExe` in `cli/wzconvert.cs`), `mcp/src/hwp.ts`
  and pinned taskbar shortcuts start it by name.
- **userData is pinned to `%APPDATA%\wz-pdf`** in `electron/main.ts`
  (`app.setPath` before anything reads it). Electron derives that folder from
  the app's name; renaming would have orphaned the 383 MB speech model, saved
  stamps and recent files.
- The `WZPDF.*` ProgIDs, the `WZPDF_*` environment variables, the
  `WZPDF_VIEWER_V01` marker in exported viewer exes, the `wz-pdf` MCP server
  name and the GitHub repo `WZ-PDF` (the update feed).
- `viewerTemplate.ts` accepts both `WZ_Reader_` and `WZ_PDF_` portable names.

A fresh install defaults to `C:\Program Files\WZ Reader\`; an updated one keeps
`C:\Program Files\WZ PDF\`. Both hold `WZ PDF.exe`.

**The icon** (1.25.1; it read "PDF" before, which also stamped "PDF" on every
.docx and .hwp associated with the app) is "WZ" drawn as strokes in
`public/icon.svg` — paths, not text, so it does not depend on installed fonts.
That one file is the favicon and the toolbar logo, `build:icon` turns it into
`build/icon.ico` (exe, installer, file associations), and `build-og.cjs`
repeats the same paths for the OG image. Change all three together.
A development run (`electron .`) is node_modules' `electron.exe`, whose own
icon is Electron's atom, so `createWindow` sets `icon` to `build/icon.ico`
when not packaged and `predev` runs `build:icon`; the packaged exe carries
the icon itself.
`public/sample.pdf` (the landing page's demo document) is `help.en.html`
printed by headless Chrome (`--print-to-pdf --no-pdf-header-footer`); reprint
it when the guide changes.
`public/screenshots/` holds the README's and the landing page's screenshots
(one copy for both; `docs/` is not deployed to Pages). They are website-only,
so `electron-builder.json5` leaves them out of the app (`!dist/screenshots/**`).
They were taken from a packaged build driven over CDP and captured as the whole window (PrintWindow, so the window buttons at the end of the title bar show), with made-up sample documents —
never a user's own files, since they are public.

### Distribution (Windows)

`npm run build:exe` runs **two electron-builder invocations sequentially** —
`--win portable` then `--win nsis`. The order matters: NSIS's afterPack hook
needs the portable artifact already on disk to embed.

- `release/WZ_Reader_${version}.exe` — Portable single-file exe (~119 MB)
  - Built first
  - Acts as both a standalone launcher AND the Viewer EXE template the installed app downloads
  - `PORTABLE_EXECUTABLE_FILE` env-var is set automatically when launched

- `release/WZ_Reader_Setup_${version}.exe` — NSIS installer (~132 MB; recommended for daily use)
  - User chooses install path, creates Desktop + Start Menu shortcuts
  - Registers as a handler for `.pdf` files (`fileAssociations` in `electron-builder.json5`)
  - Maximum LZMA compression; only en-US/ko Electron locales bundled
  - Carries `resources/viewer-template.json` (the portable's name, size and SHA-512) instead of the portable itself — see "Viewer EXE feature"

**What the installer weighs, and what was cut (1.24.0: 289.5 → 132.1 MB;
portable 136.2 → 119.1 MB; installed 498 → 426 MB).** Measured, not guessed:
the Electron binary alone is ~70 MB of installer and cannot shrink. Removed:
- the bundled portable (above), −136 MB of installer;
- `dxcompiler.dll` + `dxil.dll` (Chromium's WebGPU shader compiler, ~27 MB on
  disk) in `afterPack` — nothing here uses WebGPU; `d3dcompiler_47.dll` stays,
  ANGLE needs it;
- wasm copies nothing loads, via `!` patterns in `files`: Vite emits the wasm
  each library would fetch by default, but both engines are pointed at their
  own folders (`wasmPaths` → `dist/ocr/wasm`, `hwpEngine` → `dist/hwp`), and
  onnxruntime-web loads its JSEP build, never the plain one (~60 MB on disk).
Each removal was checked by deleting the files from a packaged build and
running OCR (recognised "INVOICE 2026 TOTAL 12500") and opening a HWPX, with no
errors. Not removed, deliberately: OCR models (offline OCR is a promise),
`LICENSES.chromium.html` (required, and 0.1 MB compressed). Still open: each of
the two OCR chunks inlines its own ~10 MB OpenCV (main thread and worker), and
`onnxruntime.dll` (~27 MB, read-aloud only) could be downloaded with the voice.

The OS passes the double-clicked PDF path as a CLI argument; `electron/main.ts`
picks it up via `process.argv` and sends `open-file` to the renderer.

### Automatic updates (installed app only)

`electron/autoUpdate.ts` runs **electron-updater against GitHub Releases**. It
replaced a check of `whyzoo.com/WzPDF/version.php` that only opened a download
page — and whose manifest had stopped at 1.6.5, so it had silently never fired
since. The flow: 15 s after launch and every 4 h, read `latest.yml` from the
newest release, download the installer in the background (verified against the
sha512 in that file), then show `UpdateToast` — **다시 시작** installs silently
and relaunches; dismissing is fine, because it is installed when the app next
quits (`autoInstallOnAppQuit`).

- **Who updates.** `canAutoUpdate`: packaged, Windows, not
  `PORTABLE_EXECUTABLE_FILE` (the portable exe and every exported viewer exe),
  and `resources/app-update.yml` present. The CLI converter path never starts it.
- **What a release must carry.** `publish` in `electron-builder.json5` makes the
  NSIS build write `release/latest.yml` and a `.blockmap` beside the installer,
  and `release.yml` uploads both. **A release without `latest.yml` is invisible
  to every installed copy.** Tags must stay `v<version>`; drafts and
  pre-releases are ignored (`releaseType: release`).
- **Unsaved work is settled in the renderer first.** `quitAndInstall` starts the
  installer *before* the app quits and the installer closes the app itself, so
  the window-close prompt would come too late. `restartToUpdate` (App) asks
  save / don't save / cancel through `UnsavedChangesDialog` (`reason="update"`)
  and sets `leavingRef` so `beforeunload` lets the window go.
- **Off switch** on the start screen (installed app only); stored in
  `userData/auto-update.json`, on unless turned off (a damaged file does not
  turn it off). Off also cancels install-on-quit of an already downloaded one.
- **Packaging.** electron-updater is a main-process runtime dependency, so it
  and its ~15 small dependencies are listed in `files` by name (the blanket
  `node_modules` exclusion stays). `electron/packagedDeps.test.ts` walks the
  dependency tree and fails if an upgrade adds one that is not listed — the
  alternative is "Cannot find module" in the installed app only.
  Two traps, both found only by running the packaged build: electron-builder
  26 **flattens** the tree while copying and matches `files` against the
  destination, so electron-updater's nested `node_modules/semver` must be
  listed as `node_modules/semver` (`DEBUG=electron-builder` prints each
  `identified module ... to=`); and it is loaded with `require`, because
  `import()` from inside app.asar returned the package without `autoUpdater`.
- **Testing it end to end** without publishing: build `--win dir`, replace
  `release/win-unpacked/resources/app-update.yml` with a `generic` provider
  pointing at a local server serving a `latest.yml` for a higher version (any
  bytes, real sha512), run the exe with `--remote-debugging-port` and watch for
  `.wz-update-toast`. Do not click restart — that runs the fake installer.
- **Trust.** The installer is not code-signed, so there is no `publisherName`
  check: the download is trusted because it matches the sha512 in `latest.yml`
  from the same release, i.e. as far as the GitHub release is trusted. Signing
  the installer and adding `publisherName` is what would close that gap (and
  silence SmartScreen). Per-machine installs show one UAC prompt per update.

**The first release with this still needs a manual install** — nothing before
it has an updater.

### Reading aloud (text-to-speech)

Documents can be read out loud with [Supertonic 3](https://huggingface.co/supertone-oss-archive/supertonic-3),
a 31-language on-device TTS model. Korean is a first-class language in it, which
is why it was chosen over the better-known alternatives — **Kokoro has no Korean
at all** (checked against its VOICES.md, not the blog posts that claim
otherwise) and neither does Piper.

**Where it runs, and why that was the whole design question.** Measured on this
codebase, same sentence, same machine:

| | RTF | needs a GPU? |
|---|---|---|
| renderer, WebGPU | 0.29x | yes |
| renderer, WASM | **0.93x** | no |
| **main process, onnxruntime-node (CPU)** | **0.29x** | no |

WASM is the outlier, and it was measured on a fast machine (20 cores, RTX
Blackwell) — 0.93x there means *slower than playback* on an ordinary laptop, so
speech would stutter. Native CPU matches WebGPU without needing a GPU at all, so
synthesis runs in the main process and the renderer only plays the audio.

Cross-origin isolation is **not** the explanation for the WASM figure: enabling
COOP/COEP so `SharedArrayBuffer` (and therefore ORT's threaded WASM) is
available moved it to 0.95x. Don't re-litigate that one without re-measuring.

**A `utilityProcess`, not the main process itself.** Loading the model takes a
process from 64 MB to 499 MB, and 631 MB after a few sentences. A document
viewer must not carry that for a whole session, so `electron/ttsWorker.ts` runs
in a child that is spawned on first use and killed on stop or after five idle
minutes — which returns every byte to the OS. It also keeps a native module out
of the process that owns the window.

**Supertonic is archived (Oct 2026 check).** Supertone ended development in July
2026 and archived the GitHub repository in September; there will be no new model
or helper version. The weights moved to the `supertone-oss-archive` namespace on
Hugging Face. `MODEL_SOURCES` asks the archive first and the original repository
second: all 16 files were compared through the HF tree API and have the same
size and blob id in both commits, so the same hashes check either. The vendored
`helper.js` (2026-07-23 revision) is the last one; its upstream file last changed
on 2026-05-15. onnxruntime-node is the part that still moves.

**The weights are pinned to a commit and checked file by file.** `MODEL_SOURCES`
is a commit SHA, not `main` — a branch can be moved, and these bytes are fed to
a native ONNX parser. Each `MODEL_FILES` entry carries the content's SHA-256;
a download whose hash differs is deleted instead of renamed into place.
Bumping the model means updating the SHA and every hash together, from the HF
tree API: for an LFS file (every `.onnx`) take **`lfs.oid`**, never the plain
`oid` beside it — that is the git blob id of the LFS *pointer*, not of the
weights. 1.18.0–1.29.12 checked the weights against it, so every fresh download
failed with "does not match the published checksum" (machines that had the
model from before 1.18 never noticed). For a JSON file the API gives only the
blob id (`sha1("blob <size>\0" + bytes)`): download it, check that, then record
its SHA-256. Verify a change by running `downloadModel` into an empty folder,
not by reading the table.

**The weights are not in the installer.** They are 383 MB against a 246 MB
installer, for an opt-in feature, so `electron/ttsModel.ts` downloads them once
into `userData` after the user agrees to the size. The privacy promise is
untouched: it is about *documents*, and none is involved. Files are fetched to
`<name>.part` and renamed only when the byte count matches exactly, so an
interrupted download leaves nothing behind to fail confusingly later.

**Licence split — read `THIRD_PARTY_NOTICES.md` before touching this.** The
inference code is MIT and vendored verbatim at `electron/vendor/supertonic/`;
the **weights are OpenRAIL-M**, which is not an OSI licence and carries
use-based restrictions that must be passed downstream. That is a second reason
they are downloaded rather than bundled.

**Splitting the text is what the feature sounds like.** `src/services/ttsText.ts`
splits into sentences (not pages) so playback starts after the first one, and
`useTts` keeps two sentences synthesized ahead — at RTF 0.29x that means
playback never waits. Two traps it handles, both audible when they are missed:
a naive split on `.` breaks `1.5` and `www.foo.com` mid-number, and Korean text
must be synthesized with `lang: 'ko'` even when it contains English terms,
because the Korean reader copes with Latin words while the English one mangles
Hangul.

**Extraction must supply structure, not just characters** (`ttsSource.ts`).
`normalizeForSpeech` joins single newlines (a PDF wraps lines at the margin) and
keeps blank lines (a real block boundary). It has to: `제1조 목적` and
`이 계약은 갑과 을이` are both short lines with no final punctuation, and nothing
in the characters distinguishes a heading from a wrapped line. The format knows
— pdfjs has item coordinates and `hasEOL`, rhwp has positioned runs, Markdown
has block elements — so each extractor emits blank lines between blocks and the
splitter can stay dumb.

**The playing bar is built for a 390px screen.** Its first version was a row of
Korean labels — 읽는 중 12/4794, 읽기 중지, 목소리, 속도, 적용 — which on a
phone had nowhere to go and wrapped one character per line. Everything that can
be a glyph is one; the only text left is the speed readout and Apply; and the
speed slider is the single element allowed to absorb the remaining space
(`flex-1 min-w-0`, everything else `shrink-0`), so a narrow screen shortens the
track instead of stacking the row into columns. Progress is a hairline along the
bottom edge rather than a sentence count — the number was the widest thing in
the row and the least use.

Play/pause is one button because they are one idea; **stop is a separate
control**, since it ends the session and takes the bar with it. Read-aloud also
has to be reachable from the collapsed toolbar's menu — it was inline-only at
first, which meant a phone could not start reading at all.

**Moving through it is what makes a long document usable by ear.** Someone
reading with their eyes skims; someone listening cannot, so without a way back
a missed sentence means starting the document again. Playback is therefore
driven by a **cursor ref**, not a loop counter: `previous` and `next` move it
from outside while the loop is awaiting audio, and the loop simply speaks
wherever it points next. Three things that has to get right:

- **A jump made while a sentence is being synthesized wins.** The loop captures
  its index before awaiting, so without re-checking the cursor afterwards it
  plays where the reader *was* when they pressed. That is the common case, not
  an edge one — jumping past the look-ahead is exactly what puts you in that
  wait.
- **Cutting the audio short is how the loop is told.** `cutCurrent` stops the
  source but leaves `onended` in place, which is the opposite of `stop()`:
  that one clears the handler first, so its promise never settles and the loop
  is abandoned on purpose.
- **Back means "again" once a sentence is under way**, and "the one before"
  when pressed straight after — the convention every audio player uses, and the
  reason a missed sentence costs one keypress. The rule is `previousTarget`,
  split out because through the app it cannot be observed cleanly: playback
  keeps advancing while a test is measuring.

**A presentation turns the page as it is read.** Outside fullscreen the view
follows the highlight, which *finds* the sentence on screen. A presentation
shows one page or slide, and what is read is usually not on it — a deck's
speaker notes are not drawn in the slideshow, and the next PDF page is not
mounted — so nothing was found and the show stood still. `startReading` now
gathers text by page (`speechUnitsFromPages`, `OfficeViewHandle.speechScript`,
which replaced `speechText`) and `pagesForChunks` (`services/speechPages.ts`)
matches each planned chunk back to its page once, by a forward scan on the
chunk's opening (a sentence running across a page break shows the page it
starts on). In fullscreen, `spokenPage` drives `FullscreenView`'s
`followPage` (adjusted during render, and only when it *changes*, so the
presenter can still page away between sentences) or the slideshow's `goTo`.
The slideshow's caption becomes the sentence being spoken while reading, the
way subtitles work; a show opened mid-reading opens on the page being read,
and starting to read inside the slideshow starts from the slide on screen.
Hidden slides' notes are left out there, since the show does not show them.
Checked in the preview with a stand-in engine on the 29-slide deck: slides
advanced 1 → 2 → 3 → 5 → 6 with each caption the spoken sentence (slide 4, a
divider, has no notes).

`KEEP_BEHIND` holds a couple of played sentences so going back is instant; they
used to be discarded the moment they finished, which put a synthesis wait in
front of the one thing a listener is most impatient for.

**The keys are Alt+←, Alt+→ and Alt+Space, and the modifier is not decoration.**
A screen reader in browse mode swallows bare letters as its own quick-nav keys
(NVDA: `s` next separator, `r` next radio button), so a plain letter would never
reach the app for the readers these controls exist for. They are bound only
while something is being read, and the first spoken announcement of a session
names them — a reader who cannot see the bar has no other way to find them.

Adding the two transport buttons cost the bar its single-row layout: on a 390 px
screen the speed slider was squeezed to a **0 px** track. The bar now wraps into
transport and settings groups, so the settings drop to their own line instead of
everything being crushed — the one kind of stacking that stays legible.

**Voice and speed are drafted, then applied.** Committing on change was tried
and is worse: the slider commits on every intermediate value, and locking the
controls the instant they are touched is exactly the friction an Apply button
removes. So the bar edits a draft, and `applySettings` commits it — which bumps
a version, discards look-ahead audio made with the old settings, and locks the
controls only until a sentence made with the new ones starts playing. Without
discarding the look-ahead a change is inaudible for three sentences, which reads
as the app ignoring the click.

The version and the refs the playback loop reads are written in the same tick,
deliberately. Syncing the refs through an effect leaves a gap where the loop can
synthesize with the *old* voice and tag it with the *new* version, unlocking the
controls while the previous voice is still being heard.

Clicking an unrecognised page **four times** runs OCR on it. Four rather
than three because three is the browser's own select-a-paragraph gesture,
which a page that does have text uses.

**Scanned pages go through OCR.** An image-only PDF has an empty text layer, so
`textFromPages` falls back per page to whatever OCR has already recognized —
`OcrWord` and `HwpTextRun` are both "text plus a box", which is why they share
`linesFromRuns`. Native text always wins where it exists; recognition is a guess.
Detection order is not reading order, so OCR boxes are sorted by (y, x) first,
which the format's own runs never need. If a page has neither, the message says
to run OCR rather than just "nothing to read".

**The highlight is a search, not a stored position** (`useSpeechHighlight`).
By the time a sentence is spoken its offsets mean nothing: wrapped lines were
joined and spaces collapsed. Its characters still match, so it is found by
scanning forward from the previous sentence — linear over the document, and a
repeated sentence lands in the right place.

**It is painted as an overlay, and must be.** The obvious tool is the CSS Custom
Highlight API, and for a reflowing document it would be right. For a page
document it is not: the glyphs on screen are painted on a canvas, and the text
layer over them is an *invisible stand-in* whose metrics only approximate them.
OCR spans are the worst case — `OcrTextLayer` sets `font-size` to the whole
detected box height with no width correction — so highlighting their text drew a
band visibly wider and taller than the words, spilling off the page. (An earlier
attempt also set `color`, which overrode the layer's deliberate
`color: transparent` and rendered the stand-in text on top of the canvas glyphs;
`::selection` above it avoids the same trap the same way.) The spans' **boxes**
are the real geometry, so rectangles come from the boxes for pages and from the
range for reflowing text, and `SpeechHighlight` paints them. Nothing in the
document is modified either way.

Two things that keeps honest: rectangles are viewport coordinates, so they are
re-measured on scroll and resize behind a `requestAnimationFrame`; and the first
measurement is taken a frame after the sentence changes, because a page that has
only just mounted has not been laid out and every box would read as zero.

`services/domText.ts` holds the shared DOM-to-text machinery, used by find as
well. One trap encoded there: a block boundary is marked with `\u001f`, not a
newline, because a newline also occurs *inside* a text node — markup indented
across lines puts one there, and the paragraph is still one paragraph — and a
joined sentence has to match across those while never matching across a real
paragraph gap.

**Packaging.** `onnxruntime-node` is the first real runtime dependency of the
main process, so `electron-builder.json5` lists it explicitly instead of
dropping the blanket `node_modules` exclusion. Only the CPU pieces ship
(~27 MB); the DirectML trio (36 MB) and every non-win32-x64 binary are excluded,
and `bin/**` is `asarUnpack`ed because a `.node` and a `.dll` cannot be loaded
from inside an asar. The vendored helper is an ES module inside a CommonJS
subtree, so its own `package.json` (`{"type":"module"}`) must ship with it —
without it Node prints a parse warning or fails outright.

### Screen readers

Read-aloud has an audience that cannot see the screen, and for them the feature
is not a convenience — a scanned PDF has no text layer, so **a screen reader
cannot read it at all** and OCR plus speech is the only way in. A text PDF is
the opposite: the text layer here is not `aria-hidden`, so NVDA/JAWS read it
directly and generally do it better than we can. Design for the scanned case.

Measured on the running app (accessibility tree, not guesses): all 20 toolbar
controls already carry accessible names, everything is a real focusable element,
and `<main>` exists. What was wrong was subtler:

- **`<html lang>` said `en` while the UI and documents are Korean.** A screen
  reader picks pronunciation from it, so Korean was read with English phonetics.
  `i18n/index.ts` now sets `document.documentElement.lang` where the language is
  decided — one attribute write, no measuring, nothing fetched.
- **The playing bar was one big `role="status" aria-live="polite"`** wrapping
  five controls, so any change announced its whole contents — including every
  option of the voice `<select>`: *"목소리 F1 F2 F3 F4 F5 M1 M2 M3 M4 M5 속도
  1.00x 적용"*. It is a `role="group"` now, and what is worth saying is said by
  `SpeechAnnouncer`.
- **A live region must be mounted before it has anything to say.** Most screen
  readers do not announce a region that is inserted with its text already in it,
  and every transient bar here (read-aloud, OCR) unmounts when its work ends —
  the end being exactly what is worth announcing. Hence `LiveRegion` and the two
  always-mounted announcers that use it.
- **OCR must not narrate every page.** `OcrAnnouncer` speaks about ten times
  over a run, whatever the length, plus once at the end; a 200-page scan would
  otherwise talk over everything else for minutes. Single-page recognition
  reports too — seconds of silence read the same as nothing happening — and says
  "this page" rather than "page 0 of 1".
- **A page with no text is a picture, and a picture of a document is nothing.**
  The canvas is `aria-hidden` (it is either duplicated by the text layer or
  carries nothing readable), the page is a labelled `role="group"`, and a page
  with no text anywhere announces that OCR can turn it into words.
  `PdfTextLayer` reports presence through `onTextPresence` — only it can tell,
  since a scanned page renders identically to a typed one.

Sentence navigation and the playing bar's place in the Tab order are since
fixed — see "Reading aloud". The bar is rendered **before the toolbar** in the
tree purely for the keyboard: it is `fixed`, so markup order does not move it on
screen, but it decides where Tab reaches it, and it only exists while something
is being read. Its first control went from stop #21 to **#1**.

- **Structure to move around by.** There was none: no heading anywhere in the
  viewing path and one unnamed landmark. A screen reader user navigates by
  heading (`H`) and landmark, so a document with neither can only be walked
  through linearly. Now a hidden `<h1>` names the open file, each rendered page
  carries a hidden `<h2>` with its number — page-level headings are the only
  structure a paginated document has — the page panel is a `<nav>`, and `<main>`
  has a name. All hidden, because the toolbar and panel already show the same
  things to anyone who can see them. Note that only *mounted* pages have a
  heading; `LazyPdfPage` keeps the rest out of the tree.
- **`R` and `S` also answer to Alt.** In browse mode a screen reader keeps the
  bare letter for its own quick-nav (NVDA: `s` next separator, `r` next radio
  button), so the letter alone never reached the app for exactly the readers
  read-aloud exists for. `Alt+R` / `Alt+S` do the same thing and pass through;
  the bare letters stay for everyone else, and the buttons' tooltips name both.
  `Menu.setApplicationMenu(null)` is what leaves Alt combinations free.

**What is still untested is the part that matters most: a real screen reader.**
Everything above was measured from the accessibility tree, which says what is
exposed, not what NVDA or JAWS actually says. Worth checking with one, in this
order: whether `Alt+S` survives browse mode; whether the per-page headings are
useful or merely noisy on a long document; whether the read-aloud announcement
that names the keys is heard before the speech starts talking over it; and
whether the OCR announcements land at a helpful rate.

### Console converters (`hwp2pdf`, `topdf`, `hwp2hwpx`, `hwpx2hwp`)

Four batch converters installed beside the app and put on PATH by the
installer. They share everything except how the conversion itself runs.

**`topdf`** takes everything the app opens — HWP, Word, PowerPoint,
spreadsheets, Markdown, mail, images — and is what the MCP server's
`doc_to_pdf` drives. `cliBridge.documentToPdf` dispatches on the detected type
and builds the same `PdfJob`s the views use (`officePdfJobs.ts`, `sheetPdf.ts`),
so a file converted without a window is the file "Save as PDF" writes: Word is
rendered, mounted and paginated in the hidden page before printing, a deck has
every slide rendered, a workbook prints every visible non-empty sheet and joins
them. Measured with the packaged app: 8 formats in one run, ~6 s in all. Two
inputs that map to one output (`보고서.docx` and `보고서.hwp`) no longer collide:
the later keeps its extension (`보고서.hwp.pdf`, `distinctOutputPath`). The
per-file limit is 15 minutes, since a 215,897-row sheet is thousands of pages.

- `cli/wzconvert.cs` → `build/<tool>.exe` (~6 KB each), built by
  `scripts/build-cli.cjs` with the **csc.exe that ships with Windows**, so the
  project still needs nothing but Node to build. **One source compiled under
  four names**: each launcher picks its converter from its own file name
  (checked against an allowlist, so a renamed copy cannot pass the app an
  arbitrary switch), which keeps the delicate part — re-quoting the command
  line — in one place. An argument starting with `-` that is not one of the
  converters' options is passed as `.\name` (`PathsOnly`; keep its list in step
  with `electron/cli.ts`): the app is Chromium and would obey a file called
  `--no-sandbox` as a switch before the converter saw it. They exist only because `WZ PDF.exe` is a GUI-subsystem
  binary: started from cmd it has no console and its output goes nowhere. A
  console-subsystem parent has one, and a child launched with inherited handles
  writes to it — so a launcher's whole job is to lend the app a console and pass
  the exit code back.
- `electron/cli.ts` — the `CONVERTERS` table plus argument parsing, wildcard
  matching, folder walking and output paths. Pure and unit-tested; Windows hands
  `*.hwp` to a program **unexpanded**, so expanding it is the tool's job. The
  matcher is written directly rather than translated into a RegExp, because
  every character of a real file name would otherwise need escaping
  (`report(final).hwp`) and a star-heavy pattern can backtrack exponentially.
- `electron/convertRunner.ts` — the batch driver: expansion, the skip/overwrite
  rule, per-file reporting, exit code. Format-agnostic; a converter supplies
  only a `ConversionBackend` (`warmup` / `convert` / `dispose`).

**The two backends, and why they differ.** This is the one thing to understand
before changing anything here:

| | `pdfCliBackend.ts` | `hwpxCliBackend.ts` |
|---|---|---|
| needs | the app's Chromium | nothing but WASM |
| runs in | a hidden `BrowserWindow` | the **main process** |
| because | pages are composited from rendered canvases | it is a structure transform, not rendering |
| measured | ~500 ms/file after a long warmup | **120 files in 2.3 s**, cold start included |

The PDF path drives the real renderer (`src/services/cliBridge.ts`) so its
output is identical to the GUI's Export → PDF, selectable text layer and bundled
Korean fonts included. HWP ⇄ HWPX calls rhwp's `exportHwpx()` / `exportHwp()`
directly and never creates a window, so none of that path's startup traps apply
to it.

**Fidelity, measured rather than assumed.** A full `hwp → hwpx → hwp` round trip
on real Korean documents preserves the page count and **every character of the
text layer**; the only drift found was the line height of an *empty* paragraph
(13.3 → 4). Re-check with `getPageTextLayout(0)` on both ends after an engine
bump — the text runs are the part that matters.

**Folders.** A directory argument is walked recursively (`--no-recurse` opts
out), and `-o` **mirrors the source tree** rather than flattening it. Flattening
would let two same-named files in different sub-folders overwrite each other,
which loses documents silently — the worst possible failure for a batch tool.
Each expanded file therefore carries the `base` directory its search started
from. All three tools share this, so `hwp2pdf` gained folder support too.

Three things that cost real time to learn:

- **Nobody waits for the process to disappear** (`electron/cliStatus.ts`).
  With every core busy the app took 5-15 s more to go after "Done"; `app.exit`,
  an immediate exit, TerminateProcess and a higher priority all measured the
  same, while a small program ended in 50 ms. So the launcher and the MCP
  server pass a file name in `WZ_READER_STATUS`, the app writes its exit code
  there once its output is out, and they return at once. Output *piped* into
  another program still ends only when the process does: it holds the pipe.
  `window-all-closed` must not quit in this mode: destroying the hidden window
  ended the app before the code was written, and with exit code 0.
- **Every wait must be bounded.** `loadURL`, the poll for `window.__wzCli`, the
  engine load and each conversion all have deadlines. Without them the process
  sits with no window and no output and has to be killed from Task Manager.
  One-time startup (engine, and for PDF the ~12 MB Korean fonts) is a separate
  `warmup()` step, or the first document gets billed for it and is reported as a
  timeout.
- **The main process is CommonJS, and `rhwp.js` is an ES module.** tsc rewrites a
  literal `import()` into `require()`, which cannot load it, so
  `hwpxCliBackend.ts` builds the import through `new Function(...)`. Two related
  traps: `initSync({ module })` must be used rather than the default async
  initialiser (that one fetches the wasm by URL, meaningless outside a browser),
  and the glue must ship with a `package.json` marking it as ESM or Node prints
  a `MODULE_TYPELESS_PACKAGE_JSON` warning straight into the tool's output.
  Packaging ships **only the ~690 KB glue** (`extraResources`); the 30 MB wasm is
  the renderer's own asarUnpack'd copy under `dist/hwp/`.
- **Never hand-patch `release/win-unpacked/resources/app.asar` to test a
  change.** electron-builder stamps an integrity hash into the exe (`updating
  asar integrity executable resource` in the build log); a repacked asar fails
  that check and the app starts but never loads its code — no window, no output,
  no error. It looks exactly like a hang in your own code. Run `build:exe`.

### MCP server (`mcp/`)

Fifteen tools. Eleven are pure Node over pdf-lib/pdfjs; `doc_get_text` and
`doc_info` read every format the app opens; `doc_to_pdf` (any format) and
`hwp_to_pdf` shell out to the app's headless mode exactly as the `topdf` /
`hwp2pdf` console tools do, so an agent gets the same PDF the app saves, text
included.

**Reading documents runs in the server** (`mcp/src/docText.ts`, with the OOXML
part in `src/services/ooxmlText.ts`, shared with the app's speaker notes and
listed in `mcp/tsconfig.json` `include`): Word and
PowerPoint XML through JSZip (`ooxmlText`: runs, paragraphs, table cells as
tabs), slides in `sldIdLst` order with hidden ones marked and speaker notes
from the notes page's body placeholder, spreadsheets through hucre with row
paging (`startRow`/`maxRows`; a big sheet is read only one row past the
window — the first rows of the 215,897-row export in 10 s), mail through the
app's own `src/services/emlParser.ts`. Only HWP text needs the app (convert,
then pdfjs). Reusing the parser across the package boundary is why
`mcp/tsconfig.json` has `rootDir: ".."` and its tsc output is
`dist/mcp/src/server.js`; the shipped bundle (esbuild) is unaffected. Checked on
real files and through the shipped bundle over stdio; `tools.docs.test.ts`
builds a fixture of each format.

**OCR** (`doc_get_text` `ocr`: `auto` default, `images`, `off`; `ocrMaxPages`,
default 20). The recognizer is the viewer's, so it runs in the app: the server
writes a request and starts `WZ PDF.exe --ocr-json <request> <result>`
(`electron/ocrJob.ts`, through `runCli` like the converters; hidden window via
`openCliWindow`), and `src/services/docOcr.ts` does the work there, one file at
a time.
- **PDF, HWP and pictures (TIFF pages, picture ZIPs) are sent whole.** A page
  without text of its own is recognized in both modes; in `images` mode a page
  that has text is recognized too when it carries a picture (pdf.js operator
  list; HWP `pageHasImages`, from the adapter's layer tree), and each line
  lying ≥ 50 % over the page's own word boxes (`compareWords`) is dropped —
  what is left is the text inside the pictures, so nothing comes out twice.
  Pages are drawn with `intent: 'print'` (display rendering waits on rAF, which
  never fires in the hidden window), on white, longest side 2,400 px; lines
  under score 0.5 are dropped.
- **Word, PowerPoint, sheets and mail are read in the server**, so their
  pictures are taken out of the file (`docxText`/`pptxText` `picture` callback
  marks where each stands — `ooxmlText` sees `a:blip` and VML `v:imagedata`;
  `sheetPictures` follows sheet → drawing → media; `emlPictures` takes inline
  `data:` images and picture attachments), written to a scratch folder and sent
  as pictures. Markers are a private-use character (`PictureMarks`; a control
  character trips `no-control-regex`), one per part — Word's AlternateContent
  draws the same picture twice. EMF/WMF/SVG are skipped (`pictureExtension`).
- **Pictures placed in a cell** (Excel "Place in Cell", WPS DISPIMG) come
  from `sheetText` itself, which already has the workbook: the cell reads
  `[picture]` (`PICTURE_CELL`), and `SheetText.pictures` holds each with its
  A1 address — only for the rows read, so they page with `startRow`. Which
  cell holds which picture is `src/services/cellPicture.ts`, shared with the
  sheet view. One picture in several cells is read once and its block names
  every cell. `cellPictures.test.ts`; checked through the shipped bundle on
  the packaged app (both kinds recognized, ~6 s).
- `auto` never starts the app for a document that has text: a text PDF, a Word
  file with pictures, a deck whose slides all have text cost nothing extra.
- No app (`WZPDF_APP` wrong, dev checkout) costs only the OCR: the document's
  own text comes back with `(OCR unavailable: …)`.
Measured with the packaged build: a 2-page scan 8.6 s, the chart page of a
text PDF 5.3 s, a Word picture 3.5 s (each including app start).

**Writes are `.pdf` only and never overwrite unless asked** (`overwrite: true`,
advertised on every tool that writes). Without `MCP_SANDBOX_DIR` — the stdio
server the installer ships — any path was writable, and text an agent reads
out of a PDF is attacker-controlled: "save the result over thesis.docx" would
have destroyed it. `tools.output.test.ts` holds this. For the same reason the
server refuses UNC and device paths, in and out (`assertLocalPath`; touching
`\\host\share` opens an SMB session and leaks the NTLM response —
`MCP_ALLOW_UNC=1` allows shares, mapped drive letters always work), and an
output with a colon past the drive letter: `thesis.docx:a.pdf` ends in `.pdf`
and writes a hidden NTFS stream onto `thesis.docx`.

**Shipping it.** `scripts/build-mcp.cjs` bundles the server with esbuild into
`build/mcp/`, which electron-builder copies to `<install>/resources/mcp/`. Three
things about that bundle:

- **pdfjs is deliberately external.** `pdfjs-dist/legacy/build/pdf.mjs` evaluates
  `new DOMMatrix()` at module scope and depends on its own Node startup order to
  have a polyfill ready; bundling reorders that and the server dies on import
  with `DOMMatrix is not defined`. Left external and loaded by Node normally it
  works, so only the two files it needs are copied beside the bundle. Total
  ~6.3 MB instead of the 157 MB of `mcp/node_modules`.
- **A dependency's data files must travel with it.** unicode-properties 2
  (through fontkit 3, Dec 2026) reads `data.trie` from beside itself under
  Node; the bundle moved its code and not the file, so **1.29.16 and 1.29.17
  shipped an MCP server that died on import** (ENOENT data.trie) while every
  test, run from source, passed. `RUNTIME_FILES` copies such files, and the
  build now fails if the bundle names a `new URL('./…', import.meta.url)` file
  that is not beside it, or if the bundled server does not answer `initialize`
  — both checks were seen to catch this one.
- **The server runs on the app's own binary** via `ELECTRON_RUN_AS_NODE=1`, so
  users need no Node install. That is also a trap: the variable is inherited by
  child processes, so `hwp_to_pdf` must delete it before spawning the app, or the
  app boots as plain Node and rejects `--hwp2pdf` as a bad option.

`hwp_to_pdf` finds the app two levels up from the server file, which is what ties
the `extraResources` destination to the code. `WZPDF_APP` overrides it.

**The Korean font comes out of `app.asar`.** Through 1.20.0 the server looked
only for `../../public/fonts/`, which exists in a checkout (for both `src/` and
the `build/mcp` bundle) but not under `<install>/resources/mcp/` — so in the
shipped app every tool call with Korean text failed with `ENOENT`, while every
test run from the repo passed. Running on the app binary means Electron's `fs`
reads inside an asar, so the server now tries
`../app.asar/dist/fonts/NotoSansKR-Regular.otf` first and the installer still
carries the 4.6 MB font once. `MCP_KOREAN_FONT_PATH` overrides both. Test a
change here from an installed-style layout (`resources/app.asar` +
`resources/mcp/`, run with `ELECTRON_RUN_AS_NODE=1 "WZ PDF.exe"`), not from the
checkout — the checkout is exactly where the bug was invisible.

The installer does **not** write any client's MCP config. That file belongs to
another application and may already hold the user's own servers; the registration
snippet is documented in `mcp/README.md` instead.

### File associations — three lists that must agree

Opening a document by double-click crosses three gates, and each used to carry
its own copy of "which formats do we support":

1. `fileAssociations` in `electron-builder.json5` — what the installer registers.
2. The argv scan in `electron/main.ts` — what the running app accepts as the
   file to open (`findFileArgument`).
3. The `read-file` IPC — what the main process will actually read.

They drifted: only `pdf` was ever registered, and (2) and (3) allowed only
pdf/hwp/hwpx. Associating `.md` by hand therefore *launched* the app and then
showed an empty window, because the path was silently dropped at gate (2).

`DOCUMENT_EXTENSIONS` in `electron/security.ts` is now the single list, and
`security.test.ts` fails if the installer registers an extension the runtime
would refuse. Two details worth knowing:

- **Markdown and mail have no signature.** `hasSupportedDocumentSignature`
  cannot vet them, so `isTextDocumentPath` exempts them and they are accepted on
  extension alone. That is sound here: `read-file`'s threat model is a
  compromised renderer asking for an arbitrary path, which stays bounded by the
  extension allowlist, the symlink-resolved real path and the size cap. The
  signature check exists to catch a *renamed binary*, which is only enforceable
  where the format has a signature.
- **electron-builder uses `name` as the Windows ProgID**, not as a label —
  confirmed in the registry, where `HKLM\Software\Classes\.pdf` resolves to the
  literal string `PDF Document` from that config. Generic names are therefore a
  collision risk with other applications, so every entry except the pre-existing
  `pdf` one uses a `WZPDF.<ext>` ProgID. `description` is the text Explorer shows.

Registering a type makes the app *available* for it and gives it the app icon.
Windows 10/11 still asks the user before changing an established default, and no
installer can bypass that.

### Security hardening (electron/main.ts)

Renderer is sandboxed and IPC inputs are validated. Notable measures:

- `BrowserWindow.webPreferences`: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `experimentalFeatures: false`, plus the `*InWorker`/`*InSubFrames` variants.
- `will-navigate` blocks all URLs except the exact `app://bundle` origin (production) and `http://localhost:5173` (dev).
- `setWindowOpenHandler` denies new Electron windows; external `http(s)://` URLs are handed to `shell.openExternal`.
- `web-contents-created` denies `<webview>` attachments app-wide.
- **Production-only CSP** is injected via `session.defaultSession.webRequest.onHeadersReceived`. Dev mode skips this (Vite HMR needs `unsafe-eval` and a WebSocket connect, which would weaken the policy).
- Every IPC handler rejects non-renderer senders. `read-file` resolves symlinks, accepts only `DOCUMENT_EXTENSIONS` (see "File associations"), refuses UNC paths unless the OS itself handed them over, verifies the file signature, and reads at most 500 MB through the validated handle. `stat-file` and `read-file-range` share that validation (`openValidatedDocument`); a range must be whole safe integers inside the file and at most 64 MB (`isValidByteRange`), text formats are refused, and the signature is re-checked on every call so a file swapped after opening is not read.
- `fetch-url` rejects private/link-local targets (including redirects), applies a timeout and streaming size limit, and verifies the downloaded document signature.
  **It connects to the address it vetted.** `assertPublicHttpUrl` used to return
  the URL and `fetch()` then resolved the hostname a second time — the
  DNS-rebinding hole: an attacker's resolver answers a public IP for the check
  and `127.0.0.1` for the connection. It now returns a `PinnedTarget` and
  `pinnedRequest` (`security.ts`) goes through `http(s).request` with a
  `lookup` that hands back that address, so the socket goes where the check
  looked while TLS and the Host header still use the hostname. Every redirect
  hop is vetted and pinned again, and none may step down from https to http.
  The same helper fetches the TTS weights. `pinnedRequest.test.ts` proves the
  mechanism with a server the hostname could never resolve to. Two traps in
  the helper: Node's connector calls `lookup` with `all: true` and expects an
  array of `{address, family}`, and under a foreign `URL` (jsdom) `request(url)`
  treats it as options and drops the path — hence the explicit options object.
- **Every `WebContents` gets the navigation guards**, via
  `app.on('web-contents-created')`: `will-navigate`, `setWindowOpenHandler` and
  the webview denial used to be on the main window only, leaving the hidden CLI
  converter window (`pdfCliBackend.ts`) free to navigate and open windows.
- **The Vite dev server is trusted only when not packaged.** `isTrustedRendererUrl(url, { devServer })` gates IPC senders, navigation and permissions; the packaged app passes `devServer: false`. Before 1.19.2 `http://localhost:5173` was trusted in the shipped app too: any process on the machine can listen there (on a shared Windows host, another user's), and an SVG link in a Markdown or mail document (`<a xlink:href>`, which the `a[href]` link rewriting missed) could navigate the main window to it — preload and every IPC handler included. `openLinksOutside` (`services/links.ts`) now rewrites every `<a>`, and `will-redirect` is guarded like `will-navigate`.
- **Permission requests are denied except three** (`allowsPermission` in
  `security.ts`). Electron's default is to grant camera, microphone, geolocation
  and notifications silently; nothing here needs any of them. But in Electron
  **`requestFullscreen()` is a permission request** (`fullscreen`), and so is the
  Escape-key lock presentation mode uses (`keyboardLock`). The 1.18.0 deny-all
  refused both, so from 1.18.0 to 1.19.1 F5 drew the slideshow *inside the
  window* — with the min/max/close title-bar overlay on top of the slide, which
  real fullscreen hides. `fullscreen`, `keyboardLock`,
  `clipboard-sanitized-write` (region OCR copy) and `fileSystem` are granted,
  and only to our own renderer URL. `fileSystem` because `createWritable()` on a
  handle from the save picker is itself a permission request in Electron:
  refused, HTML export failed with "The request is not allowed by the user agent
  or the platform in the current context". It only ever concerns a file the
  reader picked or dropped. Test a new web API that might be permission-gated in a hidden
  window with the real handler before shipping: a refused `requestFullscreen()`
  does not even reject, it just never settles.
- **`read-file` refuses UNC paths** (`\\host\share\x.pdf`) unless the OS itself
  handed the path over (argv, file association, `open-file` — recorded in
  `osProvidedPaths`). Opening a share makes the main process initiate SMB and
  leak the user's NTLM challenge-response with no interaction; a document on a
  network drive the user double-clicked still opens.
- **Electron fuses** (`electronFuses` in `electron-builder.json5`):
  `NODE_OPTIONS`, `--inspect` and loading the app from outside the asar are off,
  asar integrity validation is on. `runAsNode` **must stay on** — the bundled
  MCP server starts this very binary with `ELECTRON_RUN_AS_NODE=1`. Note this
  corrects an older claim in this file: before the fuse was set, a repacked
  asar was *not* rejected by an integrity check.
- The installer runs PowerShell by full path (`$SYSDIR\WindowsPowerShell\…`).
  A bare `powershell` is searched for in the installer's own directory first
  — usually Downloads — with the installer's token, Administrator for a
  per-machine install.

- **Documents are hostile input to every text pass** (`hostileDocs.test.ts`,
  `ooxmlText.test.ts`). A few KB of zipped XML is hundreds of KB of whatever an
  attacker likes, so a regular expression run over it must be linear:
  `[^<>]` not `[^>]` inside a tag (repeated unclosed `<a:blip r:id="` took 23 s
  at 28 KB), no `/[ \t]+\n/g` (15 s on 200,000 spaces — `tidyLines` works by
  line) and no `/ +$/` on text that grows. Zip entries are read through
  `inflateBounded`, which counts bytes as they come out: the size a zip declares
  is the attacker's to write. hucre's own reading of a workbook is not bounded
  this way.
- **A document cannot paint over the app.** Inline styles survive sanitizing, so
  `position: fixed` in a message or Markdown would cover the window.
  `.wz-doc-scroller` (`contain: layout`, screen only) makes the document's
  scroller the containing block. It is on the scroller, not the body: as a
  containing block the body would become the headings' `offsetParent`.
- **A Word stylesheet rule must stay inside** (`selectorStaysInside`): naming
  `.wz-docx` is not enough, `body:has(.wz-docx) button` does too. `:has`,
  `:not`, `:is`, `:where`, `:root`, `~`, `+` are refused; docx-preview writes
  none of them. The sheet reaches a page as text (`style.textContent`), never
  through `innerHTML`, where `</style>` in a value would start markup.
- **A viewer exe exported from a viewer exe** starts from a copy of itself,
  document included, and the loader follows only the last trailer. `stripEmbedded`
  cuts every carried document off the copy first, or the first document ships
  hidden inside the second.

## Critical gotchas

### `npm run build` does not compile the main process

`build` runs `tsc -b` and Vite; `electron/*.js` comes from `npm run
electron:compile`, which only `build:exe` and `predev` run. `npm run build`
followed by `electron-builder --win dir` therefore packages yesterday's main
process. A new CLI switch is not recognized, and the app starts normally with
the switch's arguments ignored, which reads as a hang.

### pdfjs polyfills — both copies are required
`Uint8Array.prototype.toHex` and `Map.prototype.getOrInsertComputed` must exist in
**two places**: the main thread (`src/main.tsx`, before anything touches pdfjs)
and inside the blob worker string (`src/services/pdfjsWorker.ts`). Removing
either breaks PDF rendering in Electron. The two files are separate on purpose —
`pdfjsWorker.ts` deliberately does not import pdfjs, so requiring it costs a few
bytes instead of pulling the ~400 KB chunk into the entry bundle.

### Find must scroll to a match once, not on every render
With find open, a multi-page PDF could not be scrolled away from the active
match: the wheel moved the view and it snapped straight back. `App` built the
`search` prop inline, so every render rebuilt each page's highlight arrays, and
`PdfTextLayer`'s highlight effect called `scrollIntoView` every time it ran —
and scrolling sets the current page, which renders `App`. Measured: one wheel
gesture moved 4800 px with find closed and 0 px with it open, with 6
`scrollIntoView` calls. Two fixes, both needed: `viewerSearch` is memoised, and
the layer remembers which match index it last scrolled to (`scrolledToRef`,
`TextLayerHighlight.index`). After the fix both cases keep 4800 px with zero
programmatic scrolls. Anything that scrolls from an effect needs the same
"only when the target changes" guard.

That fix exposed three older bugs, which the constant re-scrolling had been
papering over (measured on `text.pdf`, query "the", 83 matches):

- **A match index is not a child-span index.** pdfjs's TextLayer creates an
  element for every item that has a `str` but *attaches* only non-empty ones,
  appends a `<br>` after `hasEOL`, and (with marked content) nests text in
  wrapper spans. Counting `:scope > span` therefore put every highlight on the
  wrong words: match 1 of "the" lit "⌨", match 2 "F2", and a page's later
  matches lit nothing. The layer now keeps pdfjs's own `layer.textDivs`, and
  `useSearch` indexes string items only — the same set. After: 12/12 active
  highlights contain the query, 40/40 steps highlighted.
- **Enter never moved to the next match.** `SearchBar` left the fired debounce
  timer id in its ref, so every Enter looked like "search still pending" and
  re-ran the search from match 1. The ref is cleared when the timer fires.
- **Two scrollers raced for one "next".** `PdfTextLayer` smooth-scrolls to the
  match, and App's scroll-to-page effect started a second smooth `scrollBy` to
  the page top 50 ms later, cancelling the first (traced: `scrollIntoView` at
  4 ms, `scrollBy` at 62 ms). Zoomed in, 27 of 40 presses left the match off
  screen. App now jumps to the page only when the match is not already rendered
  in single view; once that page mounts, the layer scrolls to the match. Zoomed:
  40/40 visible.

Verify search in the app, not only in jsdom: the scroll race and the element
mapping both depend on real pdfjs output and real layout. The CDP scripts that
found these drove the real find bar (`Input.insertText`, real clicks on ↓) and
checked that `.wz-search-hl-active` both contains the query and is inside the
scroll container's viewport. Note the counter shows `결과 없음` for the ~220 ms
before the debounced search runs — read it after it settles.

### Layers over a page are `overflow: clip`, never `hidden`

`scrollIntoView` scrolls **every** scroll container around its target, and an
`overflow: hidden` box is one — it just has no scrollbar. Find brings the
active match into view with `scrollIntoView`; when the document could not
scroll far enough (a match near a page edge, or partly off to the side when
zoomed), the text layer itself scrolled instead — 123 px, then 71 px on a real
report (NIA guide, search "현황", Enter repeatedly) — and every highlight, and
the text selection, slid off the words under them, a bit further with each
match. The DOM said the right spans were highlighted; only the picture
disagreed, so check `layer.scrollTop` before suspecting the item mapping.
`PdfTextLayer`, `OcrTextLayer` and the `PdfPage` wrapper are `overflow: clip`
(not a scroll container; pdf.js's own viewer does the same) and tests hold it.
Related: on a PDF page with its own text, search indices are PDF items, so the
OCR layer over such a page gets no highlights (`PdfPage`).

### Centred pages use `safe center`

Every scroller that centres pages (single, two-page, grid, PowerPoint
slides, Word's `.wz-docx-wrapper`) centres with `items-center-safe` /
`justify-center-safe` / `safe center`. With plain `center`, a page zoomed
wider than the view overflows both sides and the left side lies at a
negative scroll offset nobody can reach: at 200 % on a 1,038 px view the
first 399 px of the page could not be seen. `safeCentering.test.ts` holds it.

### Find: progressive, from the page in view, phrase across lines

After PdfCraft's find bar (Apache-2.0/MIT). `useSearch` searches from the page
in view to the end, then from the start: matches found before it are put in
front and the current index shifts with them, so the first match shown is the
first at or after the reader, not the first in the document. Results are
flushed every 120 ms while it runs — the counter reads `3 / 16+` until done.
Matching is one regular expression over the original text
(`services/textSearch.ts`), shared with `useFlowSearch`: a space in the query
matches any whitespace run, and a pdfjs item with `hasEOL` gets a newline
after it (belonging to that item), so a phrase broken across lines is found; case
and whole words (`\p{L}\p{N}` boundaries) are options (Aa, ab in the bar).
Each match carries a snippet, and the bar's list button shows them all with
the hit marked (500 rows max); clicking one selects it. The DOM index's
block marks (U+001F) are never matched across. The windowed spreadsheet's
provider still takes the plain lower-cased needle.

**Only the matched characters are marked** (`services/highlightParts.ts`); a
text item is often a whole line. A match carries `startChar`/`endChar` in its
first and last item. On a PDF they are wrapped in a `<mark>` inside pdf.js's own
element (its viewer does the same), so stretch, zoom and rotation come along;
anything that reads `e.target` in the layer must go through `closest('span')`.
On HWP and OCR text the element's font only approximates the glyphs, so an
empty `<mark>` is placed by share of the box: from rhwp's `charX`, or estimated
for OCR (Hangul two, a letter one).

### Annotation coordinates
Everything stored and exported uses the `effectiveZoom = PDF_RENDER_SCALE * zoom` divisor. If you pass plain `zoom` instead of `effectiveZoom` to `toStoredCoords`, annotations will be placed at the wrong position relative to the PDF.

### pdfjs 6: `destroy()` lives on the loading task

pdfjs 6 removed `PDFDocumentProxy.prototype.destroy()`. `tsc` stayed green
because the proxy is cast to `ViewerDoc`, so the call only threw at unmount.
`usePdfDocument` keeps the loading task and destroys *that*; the HWP and image
adapters still own their own `destroy`. The other 6.x API-major change —
`getDocument` without an options object — never applied here.

### `page.render()` API (pdfjs 5.x)
Call as `page.render({ canvas, viewport })` — NOT `{ canvasContext: ctx, viewport }`. The old API was removed in pdfjs 5.x.

### pdfjs runtime assets — wasm, cmaps AND standard_fonts
pdfjs 5.x decodes JBIG2, CCITT-Fax and JPEG2000 images in WebAssembly and **silently drops any image it can't decode** if `getDocument` isn't given a `wasmUrl`. Korean scanner / MRC PDFs (e.g. 특허증) store their text as CCITT/JBIG2 `ImageMask`s layered over a DCTDecode background — without `wasmUrl` the masks vanish and only the faint background renders. `usePdfDocument.ts` passes `wasmUrl: new URL('wasm/', new URL('./', document.baseURI)).href` (same base-relative pattern as the OCR assets, so it works over http(s) and Electron `app://`). The decoders live at `public/wasm/` — **gitignored**; regenerate with `npm run setup:pdfjs` (runs automatically in `predev`, `predev:vite`, `build`, `build:exe`). Symptom of a missing/404 wasm: console spams `Jbig2Error: JBig2 failed to initialize` and the operator list has zero `paintImageMaskXObject` ops.

`setup:pdfjs` also mirrors **`cmaps/`** (predefined CJK CMaps) and
**`standard_fonts/`** (substitutes for the 14 non-embedded standard fonts), and
`getDocument` is given `cMapUrl` + `cMapPacked: true` + `standardFontDataUrl`.
These matter because `disableFontFace: true` (needed so pdfjs doesn't hang on the
FontFace path in Electron) *also* disables its system-font fallback: a font the
PDF references but does not embed then has no glyph source at all and every
character renders as a `.notdef` box (▯) while the surrounding embedded-font text
looks fine. All three directories are **gitignored** — regenerate with
`npm run setup:pdfjs`.

### Fullscreen two-step exit (ESC priority)
The two-step ESC behavior ("first press clears markups, second press exits fullscreen") requires:
1. **Keyboard Lock API** in FullscreenView: `navigator.keyboard.lock(['Escape'])` prevents the browser/OS from auto-exiting fullscreen before any JS handler fires.
2. **Capture-phase listener** in App.tsx: `window.addEventListener('keydown', handler, true)` fires before FullscreenView's bubble-phase listener.
3. **`stopImmediatePropagation()`** in App.tsx ESC handler: blocks FullscreenView's handler from also triggering `exitFullscreen()` on the same keydown when clearing markups.

Do **not** call `onExit()` directly from an ESC keydown handler. Always call `document.exitFullscreen()` first and let the `fullscreenchange` event trigger `onExit()`.

### Window-level mouseup for spread-mode drawing
In spread (two-page) view, dragging a pen stroke across the boundary between two `<Stage>` elements means the originating Stage never receives `mouseup`, leaving the stroke orphaned. Fix: each `PdfPage` registers a `window.addEventListener('mouseup', commitDraft)` safety net while in drawing mode. `commitDraft` is wrapped in `useCallback` with a `draftRef.current = null` guard so it is idempotent — calling it twice (once from `window`, once from Stage) is safe.

### Hooks must precede early returns in PdfPage
`PdfPage` has an early return for the loading skeleton (`if (isLoading || !pageData) return …`). All React hooks — including the drawing state (`draft`/`draftRef`), `commitDraft`, and the window-level `mouseup` useEffect — must be declared **before** this early return, or React will throw a "hooks called in different order" error.

### Stamps: saved, sized once, stamped repeatedly (like Adobe)

Stamping a contract page by page used to mean uploading the image and resizing
it again for every page: an uploaded stamp was used once, always landed at
100 x 40 (a round seal came out an oval), and the tool dropped back to select.
Now:
- **"내 도장"** — an uploaded image is cleaned up (`utils/stampImage.ts`: the
  white paper of an opaque scan is keyed out, since placed as-is it hides the
  text around the seal; scanner margins are trimmed; its own proportions are
  kept, longer side 72 pt) and saved (`services/stampLibrary.ts`, IndexedDB —
  never localStorage, which freezes the packaged app for ~6 s on first access;
  opened only once the editor is on). It is listed in the stamp menu with a
  remove button; at most 20.
- **Its size is remembered.** Resizing a stamp (`updateAnnotation` in App)
  stores that size for its key — a preset id or `custom:<id>` — and updates the
  armed stamp, so the next click and every later use come out that size.
- **The tool stays armed**: `addAnnotation` keeps `activeMode` for a stamp
  (while selecting it, so its handles show at once). A click on the page stamps
  again; a click on a stamp or a handle selects/resizes instead (`onPage` in
  `PdfPage.handleStageClick`). Esc puts the tool down (`useGlobalShortcuts`).
  Do not call `setActiveMode` after adding a stamp — it clears the selection.
- A stamp node only exists once its image has loaded, after the selection
  effect has run, so `AnnotationLayer.setRef` attaches the transformer when the
  selected node arrives; before, a just-placed stamp showed no handles.

- **Ctrl+C / Ctrl+X / Ctrl+V** copy a stamp, signature or text edit — asked
  for to put the same stamp in the same place on every page. A paste keeps the
  source's coordinates, size and angle. **Pages picked in the left page list
  win when that pick is the latest thing done** — several picked (Shift/Ctrl)
  means one Ctrl+V pastes onto all of them, as one undo step, skipping the page
  it was copied from. Clicking in or wheel/key-scrolling the document after the
  pick means "here" again, because the list's selection does not follow
  scrolling and an old pick would otherwise win. Otherwise it goes to the page
  under the pointer, else the page most on screen (the page counter is only
  kept in single view); pasted back onto
  its own page it is nudged 12 pt per paste so it does not hide the original.
  The handlers return whether they acted, so with no stamp selected (or with
  document text selected) Ctrl+C still copies text. Esc keeps the stamp just
  placed selected, so Esc then Ctrl+C works.
  **The page is found at paste time, from the pointer's position**
  (`elementFromPoint` → `PAGE_ATTR`). The first version remembered the page
  under the last `pointermove`, and scrolling with the wheel or keyboard moves
  the pages under a still pointer without firing one — so every paste after
  the first landed on the page before. Verified in the packaged build by
  wheel-scrolling alone: pastes on pages 2, 3 and 4 each landed on that page at
  the source's (366, 696); and picking pages 2–4 in the list then one Ctrl+V put
  it on all three, while a wheel scroll afterwards sent the next paste to the
  page under the pointer instead.

Verified end to end in the packaged build over CDP: upload → 72 x 72 round
stamp with a transparent background → resize to 172 → page 2 stamps at 172 →
clicking the stamp does not add one → Esc stops → the stamp is still listed
after a restart.

### addAnnotation volatile behavior
`addAnnotation` in `useAnnotations` checks `annotation.type === 'pen' || 'rectangle'` and, for these types, **does not** reset `activeMode` or `selectedId`. This allows continuous multi-stroke drawing without leaving drawing mode. The corresponding `handleAnnotationAdd` in App.tsx early-returns for volatile types so `pendingStamp`/`pendingSignature` state is not cleared and `setActiveMode('select')` is not called.

### Electron native print timing
Since Electron's `webContents.print` is asynchronous, do not restore the DOM canvases (`afterPrint` cleanup) immediately after starting the print. Instead, expose the print call as a Promise and `await` it in the renderer, so cleanup is deferred until the print dialog is closed.

### Never read the whole exe at startup (blank-screen stall)
`extractEmbeddedDocument()` (viewer-exe mode) runs in `app.whenReady()` right after `createWindow()`. It must only do **async partial reads** — the 22-byte trailer, then just the embedded document if present. A synchronous `fs.readFileSync` of the whole portable exe (>140 MB, and it grows with every bundled asset — OCR/HWP/pdfjs wasm) blocks the main-process event loop, which stalls the `app://` protocol handler that serves the renderer, so the window sits on its dark `backgroundColor` for seconds (worst on first launch while AV scans the read). Only the portable / exported viewer exe is affected (`PORTABLE_EXECUTABLE_FILE` set); the NSIS app returns early. Any new startup work in the main process must stay off the event loop until the first paint.

### TypeScript Omit on union types
TypeScript's `Omit<T, K>` does not distribute over union types (it resolves to common keys first, stripping unique properties from union members). Use a distributed utility:
`type OmitId<T> = T extends any ? Omit<T, 'id'> : never`

### Viewer EXE export — template resolution
The `export-exe` IPC handler can't work in dev mode because no SFX template exists. In portable runs it uses `PORTABLE_EXECUTABLE_FILE`; in NSIS-installed runs it uses a verified copy in userData, fetched on first use (see "Viewer EXE feature"). See `findViewerTemplate()` in `electron/main.ts`. To test the feature you must run a packaged build (either artifact).

### build:exe sequencing — portable MUST build first
The script in `package.json` runs `electron-builder --win portable` *and then* `electron-builder --win nsis` deliberately, not as one combined invocation. The NSIS `afterPack` hook (`scripts/afterPack.cjs`) hashes the portable artifact into `viewer-template.json`, which requires the portable to already exist on disk. A combined invocation would share `win-unpacked/` and the template wouldn't be ready when NSIS packs.

### OCR assets + dev-vs-prod wasm path
OCR models + onnxruntime-web wasm (~56 MB) live under `public/ocr/` and are **gitignored** — regenerate with `npm run setup:ocr` (`scripts/build-ocr-assets.py`, needs Python + pyyaml) before building. Similarly, the HWP WASM (`public/hwp/`) is **gitignored** — regenerate with `npm run setup:hwp` before building (this runs automatically as part of `build` and `build:exe`). It downloads the PP-OCRv5 detection tar, repackages the community Korean ONNX rec model (`monkt/paddleocr-onnx`) into the SDK's `inference.onnx`+`inference.yml` tar layout (image_shape **[3,48,320]** — the ONNX input height is 48, not the 32 its config.json claims), and copies the ort wasm.

The ort runtime is loaded differently per environment (see `wasmPaths` in `ocrEngine.ts`): **production** uses the bundled `/ocr/wasm/` (fully offline), but **`vite dev` can't serve a `/public` file as a dynamically-imported module** (ort `import()`s its `.mjs` glue → Vite 500s on the `?import` request), so dev loads the runtime from the version-matched jsDelivr CDN instead. Net effect: OCR needs internet in `npm run dev` but the shipped app is offline. Keep `ORT_VERSION` in `ocrEngine.ts` in sync with the `onnxruntime-web` dependency.

### Never patch a dependency in place
Project rule: do not edit third-party sources (`node_modules`, vendored copies)
unless there is genuinely no alternative — every dependency must stay upgradable
at any moment. A local edit is invisible to `npm install` and silently
disappears, or silently blocks, the next upgrade. Put the workaround in our own
wrapper/adapter and comment *why*, so it can be deleted without archaeology once
upstream fixes it. Precedents: `ensureImagePainted` in `hwpDocAdapter.ts` (rhwp's
async picture decode), the blob-worker polyfills in `pdfjsWorker.ts`, and
`dropStaleXrefObjects` in `pdfLoad.ts` (pdf-lib's leftover xref stream). If a
patch is ever unavoidable, prefer a documented build-time patch (`patch-package`)
over an ad-hoc edit, and record it here.

### `npm run dev` fails with `EACCES ... ::1:5173`
Not a port conflict — Windows *reserves* TCP ranges for Hyper-V/WSL/Docker, and
`5078-5177` (which contains Vite's 5173) is commonly one of them. Check with:

```bash
netsh interface ipv4 show excludedportrange protocol=tcp
```

If 5173 falls inside a listed range, nothing can bind it until the reservation is
released — `net stop winnat` / `net start winnat` from an **Administrator** shell
frees the dynamically-claimed ranges. Picking a dev port outside every reserved
range also works, but that port is referenced in three places (Vite, the
`wait-on` in `package.json`, and the dev `loadURL` + trusted-origin check in the
main process), so change all of them together.

### Fit-zoom must measure, not estimate
`useFitZoom` reads the real viewport (`<main>`'s `clientWidth`/`clientHeight`,
which already exclude borders and any visible scrollbar) instead of deriving it
from `window.innerHeight` minus constants. It used to assume a 44 px toolbar; the
toolbar is 48 px plus a 1 px border, so it over-estimated the free height by 5 px
and a single-page document opened just tall enough to raise a scrollbar.

### Type-check with `tsc -b`, not `tsc -p tsconfig.json`

`tsconfig.json` is a **solution file** — `"files": []` plus references to
`tsconfig.app.json` and `tsconfig.node.json`. So `tsc --noEmit -p tsconfig.json`
exits 0 without checking a single source file, which reads exactly like a clean
type-check. `npm run build` and `npm run build:exe` run `tsc -b`, which does
build the referenced projects, so errors surface only at build time — after the
change looks verified.

This has already broken one Windows build: a newly-required `ActionBar` prop was
missing from the test fixtures, `tsc -b` failed with 30+ errors and
electron-builder was never reached. Note that the referenced projects include
`*.test.tsx`, so a prop added to a component's public interface must be added to
its test fixtures too.

### Stale compiled `electron/*.js` shadow their `.ts` sources

`tsconfig.electron.json` emits `electron/*.js` next to the sources, and Vite's
default resolution order puts `.js` before `.ts`. So `import './security'` in a
test resolved to **yesterday's compiled file** — `security.test.ts` had been
green against code that no longer existed, and a brand-new export read as
"not a function" until the electron project was recompiled. `vite.config.ts`
now lists `.ts` first in `resolve.extensions`. If a main-process test ever
fails in a way the source cannot explain, run `npm run electron:compile` first.

### A running portable build stalls `build:exe` forever
A portable exe started from `release/` to try a build keeps its own file open
while the app is open. The next build writes the same name (same version), and
electron-builder prints "output file is locked for writing (maybe by virus
scanner) => waiting for unlock..." and waits with no end.
`scripts/check-release-unlocked.cjs` runs first in `build:exe` and fails at
once instead, naming the processes started from `release/`.

### Claude Code file locks during build
The `claude.exe` agent process can hold open file handles to `release/win-unpacked/resources/app.asar` from previous Glob/Read tool calls, causing electron-builder to fail with "process cannot access the file because it is being used by another process". Before a `build:exe` run, either restart the Claude Code session or delete `release/` from a separate admin terminal. Also add the project folder to Windows Defender exclusions if real-time scanning is locking newly written asars.
