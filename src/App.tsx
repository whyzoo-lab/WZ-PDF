import { useState, useCallback, useEffect, useLayoutEffect, useRef, lazy, Suspense, useMemo } from 'react'
import {
  type DocumentFile, EAGER_DOCUMENT_LIMIT_LABEL, EAGER_DOCUMENT_MAX_BYTES,
  isLargeDocument, pathFile, readAll,
} from './services/documentSource'
import { ActionBar } from './components/toolbar/ActionBar'
import type { WatermarkSettings } from './components/modals/WatermarkConfig'
import { usePdfDocument } from './hooks/usePdfDocument'
import { useAnnotations } from './hooks/useAnnotations'
import { useFitZoom } from './hooks/useFitZoom'
import { usePrint } from './hooks/usePrint'
import { useFullSpeed } from './hooks/useFullSpeed'
import { useExporters } from './hooks/useExporters'
import { usePageOperations } from './hooks/usePageOperations'
import { useOcr } from './hooks/useOcr'
import { useSearch } from './hooks/useSearch'
import { useOpenUrl } from './hooks/useOpenUrl'
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts'
import { useFlowSearch } from './hooks/useFlowSearch'
import { useTts } from './hooks/useTts'
import { SpeechHighlight } from './components/SpeechHighlight'
import { TtsBar } from './components/TtsBar'
import { holdFullSpeed } from './services/backgroundWork'
import { planSpeech } from './services/ttsText'
import { joinSpeechUnits, pagesForChunks, type SpeechStream, type SpeechUnit } from './services/speechPages'
import { SearchBar } from './components/SearchBar'
import { SpeechAnnouncer } from './components/SpeechAnnouncer'
import { PasswordPrompt } from './components/modals/PasswordPrompt'
import { PasswordSetPrompt } from './components/modals/PasswordSetPrompt'
import type { Annotation, OmitId, PendingStamp } from './types/annotation'
import type { AppMode, ViewMode } from './types/viewModes'
import { isFlowKind, isOfficeKind, type ImageSetEntry, type ViewerDoc } from './types/viewerDoc'
import type { PictureEdit, Size } from './services/imageEdit'
import { PictureMenu } from './components/picture/PictureMenu'
import type { PictureTool } from './components/picture/PictureTools'
import { editedPages } from './utils/editedPages'
import type { OfficePageInfo, OfficeViewHandle } from './components/office/officeView'
import type { PdfJob } from './services/officePdf'
import { MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, PAGE_ATTR } from './utils/constants'
import { captureZoomAnchor, restoreZoomAnchor, type ZoomAnchor } from './utils/zoomAnchor'
import { classifyDocFile, DOCUMENT_ACCEPT } from './utils/detectDocType'
import { pickSaveTarget, saveBlobTo, stripDocExt } from './utils/download'
import { documentFileName, openableExt } from './utils/docFileName'
import { rememberPath } from './services/documentPaths'
import { pageSuffix } from './utils/pageSuffix'
import { PagePanel } from './components/panel/PagePanel'
import { Toast } from './components/Toast'
import { VideoExportPanel, type VideoProgress } from './components/office/VideoExportPanel'
import { UpdateToast } from './components/UpdateToast'
import { useAutoUpdate } from './hooks/useAutoUpdate'
import { useStampLibrary } from './hooks/useStampLibrary'
import { customKey, type SavedStamp } from './services/stampLibrary'
import { ErrorBoundary } from './components/ErrorBoundary'
import { LANG, t } from './i18n'
import { isVolatile } from './types/annotation'
import { useEditHistory } from './hooks/useEditHistory'
import { UnsavedChangesDialog } from './components/modals/UnsavedChangesDialog'
import { RecoveryDialog, type RecoveryItem } from './components/modals/RecoveryDialog'
import { useAutosave, newRecoveryKey } from './hooks/useAutosave'
import { useOutline } from './hooks/useOutline'
import { useAppearance } from './hooks/useAppearance'
import { useCommentAuthor } from './hooks/useCommentAuthor'
import { useCommentImport } from './hooks/useCommentImport'
import { FormContext, type FormActions } from './components/forms/formContext'
import { FillContext, type FillActions, type FillTool } from './components/fill/fillContext'
import { CompareContext, type CompareMark, type CompareView } from './components/compare/compareContext'
import { RedactApplyDialog, RedactFindDialog } from './components/redact/RedactDialogs'
import type { Found } from './services/redact'
import { useSignatures } from './hooks/useSignatures'
import { SignatureBadge, SignaturePanel, SignDialog } from './components/sign/SignaturePanels'
import { SignAreaContext } from './components/sign/signContext'
import { OptimizeDialog, type OptimizePreset } from './components/modals/OptimizeDialog'
import { formatSize } from './utils/fileSize'
import type { Comparison } from './services/textCompare'
import { findFormValue } from './services/pdfForms'
import type { FormValue } from './types/annotation'
import { CommentContext, type CommentActions } from './components/comments/commentContext'
import { CommentsPanel } from './components/comments/CommentsPanel'
import { isComment, isTextMarkup, type CommentAnnotation } from './types/annotation'
import { StartScreen } from './components/StartScreen'
import { errorMessage } from './utils/errors'
import { loadPrivateMode, pickPrivateDocument, type PrivateMode } from './services/privateMode'
import LoadingIndicator from './components/LoadingIndicator'

// Modals are loaded on demand to shrink the initial bundle.
// They only render when the user actively summons them, so the round-trip
// to fetch the chunk happens during otherwise-idle interaction time.
const SignaturePad     = lazy(() => import('./components/modals/SignaturePad').then(m => ({ default: m.SignaturePad })))
const WatermarkConfig  = lazy(() => import('./components/modals/WatermarkConfig').then(m => ({ default: m.WatermarkConfig })))
const OpenUrlModal     = lazy(() => import('./components/modals/OpenUrlModal').then(m => ({ default: m.OpenUrlModal })))
const PrintPreviewModal = lazy(() => import('./components/modals/PrintPreviewModal').then(m => ({ default: m.PrintPreviewModal })))

// The viewer subtree is the app's heaviest dependency cluster (Konva + the
// pdfjs TextLayer) and renders only once a document is open — so it is loaded
// on demand. Keeping it out of the entry chunk is what lets the window paint
// its toolbar immediately instead of waiting on ~700 KB of JS that an empty
// viewer never uses.
const importPdfViewer = () => import('./components/viewer/PdfViewer')
const PdfViewer = lazy(() => importPdfViewer().then(m => ({ default: m.PdfViewer })))
// Messages render outside the page pipeline; its chunk also carries the HTML
// sanitizer, so it only loads when a .eml is actually opened.
const EmailView = lazy(() => import('./components/email/EmailView').then(m => ({ default: m.EmailView })))
// Markdown also renders as a document rather than pages; its chunk carries the
// Markdown parser, so it only loads when a .md is opened.
const MarkdownView = lazy(() => import('./components/markdown/MarkdownView').then(m => ({ default: m.MarkdownView })))
const DocxView = lazy(() => import('./components/office/DocxView').then(m => ({ default: m.DocxView })))
const SheetView = lazy(() => import('./components/office/SheetView').then(m => ({ default: m.SheetView })))
const PptxView = lazy(() => import('./components/office/PptxView').then(m => ({ default: m.PptxView })))
const ComparePanel = lazy(() => import('./components/compare/ComparePanel').then(m => ({ default: m.ComparePanel })))
const PictureTools = lazy(() => import('./components/picture/PictureTools').then(m => ({ default: m.PictureTools })))

/** The pictures each collection file held once opened — what "unsaved" is measured against. */
const entriesOfFile = new WeakMap<object, ImageSetEntry[]>()

/**
 * Pull the viewer chunks in as soon as the shell has painted.
 *
 * Deferring them fixed start-up, but it moved the cost rather than removing it:
 * the common desktop flow is "double-click a PDF", so the app booted fast and
 * then sat on the Suspense fallback while ~750 KB (viewer + pdfjs) downloaded —
 * a second, now-visible wait that felt slower than the old single one.
 *
 * Fetching them right after first paint gets both halves: the first frame still
 * only needs the entry chunk, and by the time a document is ready the modules
 * are already in the registry, so <Suspense> resolves without ever showing its
 * fallback. Fire-and-forget on purpose — a failure here is not an error, the
 * real import on the render path will surface it.
 */
function prefetchViewerChunks(): void {
  void importPdfViewer().catch(() => {})
  void import('pdfjs-dist').catch(() => {})
}

/** What Ctrl+C / Ctrl+V act on: things placed on a page, not markup or watermarks. */
const COPYABLE_ANNOTATIONS: ReadonlySet<string> = new Set(['stamp', 'signature', 'textEdit'])
/** How far a copy pasted onto its own page is moved off the original (PDF points). */
const PASTE_NUDGE = 12

/** A preset stamp's size until the reader resizes one (PDF points). */
const DEFAULT_PRESET_STAMP_SIZE = { width: 100, height: 40 }

/** How long "opening…" may stand in for the start screen at launch. */
const OPENING_AT_LAUNCH_DEADLINE_MS = 15_000

/** One query-string parameter of the page, or null. */
function queryParam(name: string): string | null {
  try { return new URLSearchParams(window.location.search).get(name) } catch { return null }
}

/** How many documents can be open at once, in tabs. */
const MAX_TABS = 20

export default function App() {
  // ── Document state ────────────────────────────────────────────────────────
  const [file, setFile] = useState<DocumentFile | null>(null)
  const [fileBytes, setFileBytes] = useState<ArrayBuffer | null>(null)
  // Open documents, one tab each (see "Tabs" below); the one in front has no snapshot.
  type TabSnap = {
    file: DocumentFile; annotations: Annotation[]; history: { past: unknown[]; future: unknown[] }
    savedState: { file: DocumentFile | null; annotations: readonly Annotation[] }; markdownDirty: boolean; markdownText: string | null
    openedDoc: { file: DocumentFile; path?: string } | null; recoveryKey: string
    zoom: number; rotation: number; viewMode: ViewMode; page: number; appMode: AppMode
    chosenPassword: { from: string | null; value: string | null }; ocr: Map<number, import('./types/ocr').OcrPageResult>
    unsaved: boolean
  }
  const [tabs, setTabs] = useState<{ id: string; snap: TabSnap | null }[]>([])
  const tabsRef = useRef(tabs)
  useLayoutEffect(() => { tabsRef.current = tabs })

  // ── View state ────────────────────────────────────────────────────────────
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)       // 0 | 90 | 180 | 270
  const [appMode, setAppMode] = useState<AppMode>('viewer')
  // Embed mode (?embed in the URL): chrome-less read-only viewer for <iframe>
  // website embedding. Read once at startup.
  const [embed] = useState(() => {
    try { return new URLSearchParams(window.location.search).has('embed') } catch { return false }
  })
  // Private mode (services/privateMode.ts): the web viewer shows only what the
  // server's private.json designates, view only. Decided by a file on the
  // server, never by the address bar; never in the desktop app.
  const [privateMode, setPrivateMode] = useState<PrivateMode>(() =>
    window.electronAPI ? { status: 'off' } : { status: 'pending' })
  useEffect(() => {
    if (window.electronAPI) return
    let cancelled = false
    // Next to the page itself, not its <base>: the same thing on an ordinary
    // deployment, but it lets a copy of app.html in a sub-folder share the
    // parent's assets through <base href="../"> while carrying a config of its
    // own (the Pages site's private-mode demo, scripts/build-private-demo.cjs).
    void loadPrivateMode(window.location.href).then(mode => { if (!cancelled) setPrivateMode(mode) })
    return () => { cancelled = true }
  }, [])
  // Locked until the server has answered as well: a document dropped in that
  // moment would otherwise slip past a private deployment.
  const locked = privateMode.status !== 'off'
  const chromeless = embed || locked
  const canPrint = !locked || (privateMode.status === 'on' && privateMode.config.print)
  const [viewMode, setViewMode] = useState<ViewMode>('single')
  const [fullscreenLayout, setFullscreenLayout] = useState<'single' | 'spread'>('single')
  // First page shown in presentation mode: 1 for F5 and the toolbar button, the
  // page in view for Shift+F5.
  const [fullscreenStartPage, setFullscreenStartPage] = useState(1)
  const [scrollToPage, setScrollToPage] = useState<number | null>(null)
  const [currentPage, setCurrentPage] = useState(1)
  const [isPanelOpen, setIsPanelOpen] = useState(false)

  // ── Editing state (pending placement, modals) ─────────────────────────────
  const [pendingStamp, setPendingStamp] = useState<PendingStamp | null>(null)
  const [pendingSignature, setPendingSignature] = useState<string | null>(null)
  const [showSignaturePad, setShowSignaturePad] = useState(false)
  const [showWatermarkConfig, setShowWatermarkConfig] = useState(false)
  // Open while the reader is choosing a password for an encrypted export.
  const [askEncryptPassword, setAskEncryptPassword] = useState(false)

  // ── Search state ──────────────────────────────────────────────────────────
  const [showSearch, setShowSearch] = useState(false)

  // ── UI state ──────────────────────────────────────────────────────────────
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null)
  const showToast = useCallback((message: string) => {
    setToast({ id: Date.now(), message })
  }, [])

  // Track the view mode before entering fullscreen so we can restore on exit
  const prevViewModeRef = useRef<ViewMode>('single')
  const fileInputRef = useRef<HTMLInputElement>(null)
  // The viewer viewport — measured by useFitZoom so auto-fit uses real space.
  const mainRef = useRef<HTMLElement>(null)

  // The password each opened File was unlocked with, so a tab brought back to
  // the front (its document opened again) does not ask for it a second time.
  const knownPasswords = useRef(new WeakMap<DocumentFile, string>())
  const knownPassword = useCallback((f: DocumentFile) => knownPasswords.current.get(f), [])
  const {
    pdfDoc, numPages, isLoading, error, kind, email, markdown, office,
    passwordPrompt, submitPassword, cancelPassword, documentPassword,
    startPage,
  } = usePdfDocument(file, knownPassword)
  useEffect(() => { if (file && documentPassword) knownPasswords.current.set(file, documentPassword) }, [file, documentPassword])
  // The PDF's digital signatures (a page edit, redaction or size reduction
  // rewrites the whole file, and they stop covering it — said when it happens).
  const signatures = useSignatures(fileBytes, kind)
  const signed = signatures.length > 0
  // A reflowing document is loaded and on screen. Guarded on the payload as
  // well as the kind so it is false during the load, when there is nothing to
  // zoom, print or present yet.
  const flowDoc = isFlowKind(kind) && (markdown !== null || email !== null || office !== null)
  // The name in the title: the document's, or for pictures the one in view —
  // a folder of photos is paged through like a viewer, picture by picture.
  const displayName = kind === 'image' && pdfDoc?.images && file
    ? pdfDoc.images.nameOf(Math.min(Math.max(1, currentPage), pdfDoc.images.entries.length))
    : (file?.name ?? '')
  // Word, PowerPoint and spreadsheets: what their view offers the toolbar
  // (fit width, page jumps, a PDF of the document), and — for the paged two —
  // which page is on screen.
  const officeHandleRef = useRef<OfficeViewHandle | null>(null)
  const [officePages, setOfficePages] = useState<OfficePageInfo | null>(null)
  const pagedOffice = office !== null && office.kind !== 'sheet' && officePages !== null
  // A deck's speaker notes under each slide; shown unless the reader hides them.
  const [showSlideNotes, setShowSlideNotes] = useState(true)
  const {
    annotations,
    selectedId,
    activeMode,
    addAnnotation: addAnnotationRaw,
    updateAnnotation: updateAnnotationRaw,
    removeAnnotation: removeAnnotationRaw,
    selectAnnotation,
    setActiveMode,
    remapAnnotations,
    clearMarkups: clearMarkupsRaw,
    replaceAnnotations,
  } = useAnnotations()

  // ── Undo / redo ───────────────────────────────────────────────────────────
  // One history over annotations and the document itself: a page edit swaps
  // `file` for the edited bytes, so restoring the old `file` undoes it. Every
  // change goes through the wrappers below, which record the state first.
  // The reader's page, kept through a change that reloads a picture collection.
  const currentPageRef = useRef(1)
  const stayOnPage = useRef<number | null>(null)
  const editSnapshot = useMemo(() => ({ annotations, file }), [annotations, file])
  const restoreSnapshot = useCallback((snap: { annotations: Annotation[]; file: DocumentFile | null }) => {
    replaceAnnotations(snap.annotations)
    stayOnPage.current = currentPageRef.current
    setFile(snap.file)
  }, [replaceAnnotations])
  const history = useEditHistory(editSnapshot, restoreSnapshot)
  const { record: recordEdit, reset: resetHistory } = history

  const addAnnotation = useCallback((a: OmitId<Annotation>) => {
    recordEdit()
    return addAnnotationRaw(a)
  }, [recordEdit, addAnnotationRaw])
  // Saved stamps ("내 도장"), loaded once the editor is switched on.
  const stampLibrary = useStampLibrary(appMode === 'editor')
  const { rememberSize: rememberStampSize } = stampLibrary
  const annotationsRef = useRef(annotations)
  useLayoutEffect(() => { annotationsRef.current = annotations })
  const updateAnnotation = useCallback((id: string, updates: Partial<Annotation>) => {
    recordEdit()
    updateAnnotationRaw(id, updates)
    // Resizing a stamp sets that stamp's size from now on: the next one placed
    // (the tool stays armed) and every later use come out the same size.
    const target = annotationsRef.current.find(a => a.id === id)
    if (target?.type === 'stamp' && target.presetId && updates.width !== undefined && updates.height !== undefined) {
      const size = { width: updates.width, height: updates.height }
      const key = target.presetId
      setPendingStamp(p => (p && p.presetId === key ? { ...p, ...size } : p))
      void rememberStampSize(key, size)
    }
  }, [recordEdit, updateAnnotationRaw, rememberStampSize])
  const removeAnnotation = useCallback((id: string) => {
    recordEdit()
    removeAnnotationRaw(id)
  }, [recordEdit, removeAnnotationRaw])
  const clearMarkups = useCallback(() => {
    if (!annotations.some(isVolatile)) return
    recordEdit()
    clearMarkupsRaw()
  }, [annotations, recordEdit, clearMarkupsRaw])

  // ── Unsaved changes ───────────────────────────────────────────────────────
  // What was last opened or saved, compared by identity: annotations are
  // immutable and a page edit replaces `file`, so "changed" is a reference
  // comparison. Pen and rectangle never reach a saved file, so they don't count.
  const [savedState, setSavedState] = useState<{ file: DocumentFile | null; annotations: readonly Annotation[] }>({ file: null, annotations: [] })

  // ── The file's own comments ───────────────────────────────────────────────
  // Read once it opens and added as they are — not as an edit: the document is
  // no more unsaved than it was, and there is nothing to undo.
  const addImportedComments = useCallback((list: CommentAnnotation[]) => {
    replaceAnnotations([...annotationsRef.current, ...list])
    setSavedState(s => ({ ...s, annotations: [...s.annotations, ...list] }))
  }, [replaceAnnotations])

  const lastingAnnotations = useMemo(() => annotations.filter(a => !isVolatile(a)), [annotations])
  const [markdownDirty, setMarkdownDirty] = useState(false)
  const unsaved = file !== null && (
    markdownDirty
    || file !== savedState.file
    || lastingAnnotations.length !== savedState.annotations.length
    || lastingAnnotations.some((a, i) => a !== savedState.annotations[i])
  )
  const markSaved = useCallback(() => {
    setSavedState({ file, annotations: lastingAnnotations })
  }, [file, lastingAnnotations])
  const markdownSaveRef = useRef<(() => Promise<boolean>) | null>(null)
  const markdownTextRef = useRef<(() => string) | null>(null)
  const getMarkdownText = useCallback(() => markdownTextRef.current?.() ?? null, [])

  // ── Autosave for crash recovery (desktop) ─────────────────────────────────
  // The document as opened (a page edit replaces `file`, not this), where it
  // came from, and the key its recovery entry is written under.
  const [openedDoc, setOpenedDoc] = useState<{ file: DocumentFile; path?: string } | null>(null)
  const recoveryKeyRef = useRef(newRecoveryKey())
  const commentImport = useCommentImport(pdfDoc, kind, numPages, annotations, addImportedComments, openedDoc)
  // Markdown brought back from a recovery entry, shown as unsaved edits.
  const [recoveredMarkdown, setRecoveredMarkdown] = useState<{ file: DocumentFile; text: string } | null>(null)
  useAutosave({
    file, openedFile: openedDoc?.file ?? null, savedFile: savedState.file,
    savedPictures: () => (savedState.file && entriesOfFile.get(savedState.file)) || null, path: openedDoc?.path, unsaved,
    encrypted: !!documentPassword, annotations: lastingAnnotations, markdownText: getMarkdownText,
  }, recoveryKeyRef, key => tabsRef.current.some(t => t.snap?.recoveryKey === key && t.snap.unsaved))

  // Why there are no bytes to save from, when that is not just "still reading".
  const bytesUnavailable = file && isLargeDocument(file)
    ? t('doc.tooLargeToEdit', { limit: EAGER_DOCUMENT_LIMIT_LABEL })
    : null
  // Adding, deleting and reordering pages rewrite a PDF with pdf-lib. A HWP or
  // an image has no PDF to rewrite: handing its bytes over failed with "Failed
  // to parse PDF document … No PDF header found". Stamps, signatures and
  // watermarks still work on those pages (they are saved into a PDF), so the
  // edit switch stays; only the page tools are withheld.
  // A PDF's pages are edited in its bytes, an image collection's in its list of
  // pictures (services/imageSetOps.ts); HWP and single-format others are fixed.
  const pagesEditable = kind === 'pdf' || (kind === 'image' && !!pdfDoc?.images)
  const pageEditUnavailable = bytesUnavailable ?? (pagesEditable ? null : t('panel.pdfOnly'))

  // ── Hooks: feature bundles ────────────────────────────────────────────────
  const { fitWidth } = useFitZoom({ pdfDoc, viewMode, rotation, setZoom, viewportRef: mainRef })

  /**
   * What the next save should do about a password: a string puts one on, null
   * saves unlocked. The padlock only edits this — nothing is written until the
   * reader saves — so setting a password and choosing where the file goes stay
   * two separate decisions.
   *
   * Keyed to the document it was chosen for, like the Markdown edit buffer, so
   * opening another file reseeds it without an effect that would setState after
   * render. The default is the password the document arrived with: one that
   * came locked stays locked unless the reader says otherwise.
   */
  const [chosenPassword, setChosenPassword] =
    useState<{ from: string | null; value: string | null }>({ from: null, value: null })

  const savePassword = chosenPassword.from === documentPassword
    ? chosenPassword.value
    : documentPassword
  const update = useAutoUpdate()
  const ocr = useOcr(pdfDoc, numPages)
  // Declared with the other feature hooks, not down with the speech wiring,
  // because opening a document has to be able to stop it.
  const tts = useTts()
  const search = useSearch(pdfDoc, numPages, (page) => {
    const r = ocr.ocrResults.get(page)
    return r && r.status === 'done' ? r.words.map(w => w.text) : undefined
  }, currentPage)
  // Find-in-document comes in two flavours because the documents do: pdfjs text
  // items for pages, live DOM for the reflowing formats. `findBar` picks the one
  // that matches what is open, so the SearchBar itself stays format-agnostic.
  const flowSearch = useFlowSearch(flowDoc, showSearch)
  const outline = useOutline(pdfDoc)
  const [appearance, setAppearance] = useAppearance()
  const [commentAuthor, setCommentAuthor] = useCommentAuthor()
  const commentActions = useMemo<CommentActions>(
    () => ({ author: commentAuthor, canEdit: appMode === 'editor' && !chromeless, remove: removeAnnotation }),
    [commentAuthor, appMode, chromeless, removeAnnotation],
  )
  const comments = useMemo(() => annotations.filter(isComment), [annotations])

  // ── Form fields ───────────────────────────────────────────────────────────
  // One `formValue` annotation per field name, so a fill is undone, saved and
  // recovered like any edit. Set back to the file's own value, it goes away.
  const setField = useCallback((name: string, value: FormValue, page: number, original: FormValue) => {
    const same = (a: FormValue, b: FormValue) => JSON.stringify(a) === JSON.stringify(b)
    const existing = findFormValue(annotationsRef.current, name)
    if (existing) {
      if (same(existing.value, value)) return
      if (same(value, original)) removeAnnotation(existing.id)
      else updateAnnotation(existing.id, { value })
    } else if (!same(value, original)) {
      addAnnotation({ type: 'formValue', fieldName: name, value, page, x: 0, y: 0, width: 0, height: 0, rotation: 0 })
    }
  }, [addAnnotation, updateAnnotation, removeAnnotation])
  const formActions = useMemo<FormActions>(() => ({ canFill: !chromeless, setField }), [chromeless, setField])

  // ── Fill & Sign ───────────────────────────────────────────────────────────
  const [fillTool, setFillTool] = useState<FillTool>('text')
  const fillActions = useMemo<FillActions>(() => ({
    tool: fillTool, canEdit: appMode === 'editor' && !chromeless, remove: removeAnnotation, update: updateAnnotation,
  }), [fillTool, appMode, chromeless, removeAnnotation, updateAnnotation])
  const handleFillTool = useCallback((tool: FillTool) => {
    setFillTool(tool)
    setActiveMode('fill')
  }, [setActiveMode])

  // ── Compare with another file ─────────────────────────────────────────────
  // The picked file is the earlier version; the open document is the new one,
  // and its pages carry the marks. Belongs to the document it was made for.
  const [comparison, setComparison] = useState<{ doc: ViewerDoc; oldName: string; result: Comparison } | null>(null)
  const [compareActive, setCompareActive] = useState<number | null>(null)
  const shownComparison = comparison && comparison.doc === pdfDoc ? comparison : null
  const compareView = useMemo<CompareView>(() => {
    const marks = new Map<number, CompareMark[]>()
    shownComparison?.result.changes.forEach((c, index) => {
      const list = marks.get(c.new.page) ?? []
      list.push({ index, kind: c.kind, rects: c.new.rects, near: c.new.near })
      marks.set(c.new.page, list)
    })
    return { marks, active: compareActive }
  }, [shownComparison, compareActive])
  const handleCompare = useCallback(() => {
    if (!pdfDoc) return
    const doc = pdfDoc
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = DOCUMENT_ACCEPT
    input.onchange = () => {
      const picked = input.files?.[0]
      if (!picked) return
      showToast(t('compare.running'))
      const release = holdFullSpeed()
      void (async () => {
        try {
          const [{ wordsOfDocument, wordsOfFile }, { compareWords }] = await Promise.all([
            import('./services/compareWords'), import('./services/textCompare'),
          ])
          const [older, current] = await Promise.all([wordsOfFile(picked), wordsOfDocument(doc, kind, numPages, ocr.ocrResults)])
          if (current.length === 0) { showToast(t('compare.noText')); return }
          const result = compareWords(older.words, current)
          setComparison({ doc, oldName: picked.name, result })
          setCompareActive(null)
          showToast(result.changes.length ? t('compare.found', { n: result.changes.length }) : t('compare.identical'))
        } catch (err) {
          showToast(err instanceof Error && err.message === 'unsupported' ? t('compare.unsupported') : t('compare.failed', { error: errorMessage(err) }))
        } finally {
          release()
        }
      })()
    }
    input.click()
  }, [pdfDoc, kind, numPages, ocr.ocrResults, showToast])
  const pickChange = useCallback((index: number) => {
    setCompareActive(index)
    const c = shownComparison?.result.changes[index]
    if (!c) return
    setScrollToPage(c.new.page)
    if (viewMode === 'grid') setViewMode('single')
  }, [shownComparison, viewMode])
  // ── Reduce file size (PDF) ────────────────────────────────────────────────
  // Like a page edit: the file is replaced (one undo step) and saved as usual.
  const [optimizing, setOptimizing] = useState<boolean | null>(null)
  const runOptimize = useCallback(async (choice: { preset: OptimizePreset; removeHidden: boolean; dropTags: boolean }) => {
    if (!fileBytes) return
    setOptimizing(true)
    try {
      const [{ optimizePdf, PRESETS }, { canvasCodec }] = await Promise.all([import('./services/pdfOptimize'), import('./services/optimizeRuntime')])
      let input = fileBytes
      if (choice.removeHidden) {
        const [{ loadPdfForWriting }, { removeHiddenInformation }] = await Promise.all([import('./services/pdfLoad'), import('./services/redact')])
        const doc = await loadPdfForWriting(fileBytes, documentPassword ?? undefined)
        removeHiddenInformation(doc)
        const b = await doc.save()
        input = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
      }
      const { bytes, report } = await optimizePdf(input, { ...PRESETS[choice.preset], dropTags: choice.dropTags }, canvasCodec, choice.removeHidden ? undefined : documentPassword ?? undefined)
      setOptimizing(null)
      if (report.after >= report.before && !choice.removeHidden) { showToast(t('optimize.noGain', { size: formatSize(report.before) })); return }
      recordEdit()
      setFile(new File([bytes as Uint8Array<ArrayBuffer>], file?.name ?? 'document.pdf', { type: 'application/pdf' }))
      showToast(t('optimize.done', { before: formatSize(report.before), after: formatSize(report.after), images: report.imagesResampled }))
      if (signed) setTimeout(() => setToast({ id: Date.now(), message: t('sign.brokenByEdit') }), 2600)
    } catch (err) {
      setOptimizing(null)
      showToast(t('optimize.failed', { error: errorMessage(err) }))
    }
  }, [fileBytes, documentPassword, recordEdit, file, showToast, signed])

  // ── Redaction (PDF) ───────────────────────────────────────────────────────
  const redactMarks = useMemo(() => annotations.filter(a => a.type === 'redact'), [annotations])
  const [redactDialog, setRedactDialog] = useState<'apply' | 'find' | null>(null)
  const [redacting, setRedacting] = useState(false)
  const applyRedaction = useCallback(async (removeHidden: boolean) => {
    if (!pdfDoc || !fileBytes || redactMarks.length === 0) return
    setRedacting(true)
    try {
      const { redactDocument } = await import('./services/redactRuntime')
      const byPage = new Map<number, { x: number; y: number; width: number; height: number }[]>()
      for (const m of redactMarks) if (m.type === 'redact') byPage.set(m.page, [...(byPage.get(m.page) ?? []), ...m.rects])
      const marks = [...byPage].map(([page, rects]) => ({ page, rects }))
      const { bytes, report } = await redactDocument(pdfDoc, fileBytes, marks, {
        password: documentPassword ?? undefined, removeHidden, ocr: ocr.ocrResults,
      })
      // One undo step: the marks go, comments over them go, the file is the redacted one.
      const { intersects } = await import('./services/redact')
      const touched = (a: Annotation) => (isComment(a) || a.type === 'fill') && (byPage.get(a.page) ?? []).some(r =>
        (isTextMarkup(a) ? a.rects : [a]).some(b => intersects(b, r)))
      recordEdit()
      replaceAnnotations(annotationsRef.current.filter(a => a.type !== 'redact' && !touched(a)))
      setFile(new File([bytes as Uint8Array<ArrayBuffer>], file?.name ?? 'document.pdf', { type: 'application/pdf' }))
      setRedactDialog(null)
      setActiveMode(null)
      showToast(t('redact.done', { boxes: report.boxes, pages: report.pages, words: report.wordsRemoved }))
    } catch (err) {
      showToast(t('redact.failed', { error: errorMessage(err) }))
    } finally {
      setRedacting(false)
    }
  }, [pdfDoc, fileBytes, redactMarks, documentPassword, ocr.ocrResults, recordEdit, replaceAnnotations, file, setActiveMode, showToast])
  const findForRedaction = useCallback(async (patterns: string[], text: string): Promise<Found[]> => {
    if (!pdfDoc) return []
    const [{ wordsOfPage }, { findInWords, REDACT_PATTERNS, literal }] = await Promise.all([
      import('./services/compareWords'), import('./services/redact'),
    ])
    const chosen = REDACT_PATTERNS.filter(p => patterns.includes(p.id))
    if (text.trim()) chosen.push({ id: 'text', re: literal(text) })
    const out: Found[] = []
    const release = holdFullSpeed()
    try {
      for (let p = 1; p <= numPages; p++) {
        const words = (await wordsOfPage(pdfDoc, kind, p, ocr.ocrResults)).filter(w => w.rect) as { text: string; rect: { x: number; y: number; width: number; height: number } }[]
        out.push(...findInWords(p, words, chosen))
      }
    } finally {
      release()
    }
    return out
  }, [pdfDoc, kind, numPages, ocr.ocrResults])
  const markFound = useCallback((found: Found[]) => {
    if (found.length === 0) { setRedactDialog(null); return }
    recordEdit()
    for (const f of found) {
      const xs = f.rects.map(r => r.x), ys = f.rects.map(r => r.y)
      const x = Math.min(...xs), y = Math.min(...ys)
      addAnnotationRaw({
        type: 'redact', page: f.page, rects: f.rects, text: f.text, rotation: 0, x, y,
        width: Math.max(...f.rects.map(r => r.x + r.width)) - x, height: Math.max(...f.rects.map(r => r.y + r.height)) - y,
      })
    }
    setRedactDialog(null)
    showToast(t('redact.marked', { n: found.length }))
  }, [recordEdit, addAnnotationRaw, showToast])
  const clearRedactMarks = useCallback(() => {
    if (redactMarks.length === 0) return
    recordEdit()
    replaceAnnotations(annotationsRef.current.filter(a => a.type !== 'redact'))
  }, [redactMarks, recordEdit, replaceAnnotations])
  const redactActions = useMemo(() => kind === 'pdf' && !chromeless && fileBytes ? {
    pending: redactMarks.length,
    onArm: (mode: 'redact' | 'redactArea') => setActiveMode(mode),
    onFind: () => setRedactDialog('find'),
    onApply: () => setRedactDialog('apply'),
    onClear: clearRedactMarks,
  } : undefined, [kind, chromeless, fileBytes, redactMarks.length, setActiveMode, clearRedactMarks])

  const saveCompareReport = useCallback(async () => {
    if (!shownComparison) return
    try {
      const { compareReport } = await import('./services/textCompare')
      const { pickSaveTarget, saveBlobTo } = await import('./utils/download')
      const c = shownComparison.result
      const text = compareReport(c, shownComparison.oldName, file?.name ?? '', {
        title: t('compare.reportTitle'), old: t('compare.old'), new: t('compare.new'),
        summary: t('compare.summary', { n: c.changes.length, r: c.changes.filter(x => x.kind === 'replaced').length, i: c.changes.filter(x => x.kind === 'inserted').length, d: c.changes.filter(x => x.kind === 'deleted').length }),
        identical: t('compare.identical'),
        kind: { replaced: t('compare.kind.replaced'), inserted: t('compare.kind.inserted'), deleted: t('compare.kind.deleted') },
        page: (o, n) => t('compare.pages', { o, n }),
      })
      const name = `${(file?.name ?? 'document').replace(/\.[^.]+$/, '')}_compare.txt`
      const target = await pickSaveTarget(name, { description: t('compare.reportType'), accept: { 'text/plain': ['.txt'] } })
      if (await saveBlobTo(target, new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' }), name)) showToast(t('compare.reportSaved', { name }))
    } catch (err) {
      // A failed write used to be an unhandled rejection: the picker closed
      // and nothing said the report was not saved.
      console.error('compare report save failed:', err)
      showToast(errorMessage(err))
    }
  }, [shownComparison, file, showToast])
  const goToComment = useCallback((a: CommentAnnotation) => {
    setScrollToPage(a.page)
    if (viewMode === 'grid') setViewMode('single')
    selectAnnotation(a.id)
  }, [viewMode, selectAnnotation])
  const { handlePrint, previewThenPrint, isPrinting, printProgress, previewPages, confirmPrint, cancelPrint } = usePrint({ pdfDoc, numPages, annotations, onError: showToast })
  const {
    isExporting,
    handleSaveOriginal,
    handleExportPdf,
    handleExportSpreads,
    handleExportHtml,
    handleExportImages,
    handleExportExe,
    pdfForSigning,
  } = useExporters({
    commentImport,
    file, fileBytes, pdfDoc, numPages, annotations, kind, documentPassword, savePassword,
    ocrResults: ocr.ocrResults,
    bytesUnavailable, onSuccess: showToast, onError: showToast, onPdfSaved: markSaved, onPictureSaved: page => pictureSavedRef.current(page),
    getMarkdownText, currentPage,
  })

  // ── Pictures: information, resizing, cropping ─────────────────────────────
  // An edited picture takes the original's place in the collection, so undo,
  // print and "save as PDF" need nothing new. When edited pictures are all
  // that changed, saving means saving the picture, not a PDF of the folder.
  const images = kind === 'image' ? pdfDoc?.images ?? null : null
  useEffect(() => { if (file && images) entriesOfFile.set(file, images.entries) }, [file, images])
  const [writtenPictures, setWrittenPictures] = useState<ReadonlySet<string>>(new Set())
  const marksUnchanged = lastingAnnotations.length === savedState.annotations.length
    && lastingAnnotations.every((a, i) => a === savedState.annotations[i])
  const unsavedPicturesGiven = (written: ReadonlySet<string>): number[] | null => {
    const saved = savedState.file && entriesOfFile.get(savedState.file)
    return images && saved && marksUnchanged ? editedPages(saved, images.entries, images.isEdited, written) : null
  }
  const unsavedPictures = unsavedPicturesGiven(writtenPictures)
  const pictureSavedRef = useRef<(page: number) => void>(() => {})
  useLayoutEffect(() => {
    pictureSavedRef.current = page => {
      if (!images?.isEdited(page)) return
      const written = new Set(writtenPictures).add(images.entries[page - 1].src)
      setWrittenPictures(written)
      if (unsavedPicturesGiven(written)?.length === 0) markSaved()
    }
  })

  const [pictureMenu, setPictureMenu] = useState<{ x: number; y: number; page: number } | null>(null)
  const closePictureMenu = useCallback(() => setPictureMenu(null), [])
  const [pictureTool, setPictureTool] = useState<{ tool: PictureTool; page: number; entry: ImageSetEntry; doc: ViewerDoc } | null>(null)
  const openPictureTool = (tool: PictureTool, page: number) => {
    const entry = images?.entries[page - 1]
    if (entry && pdfDoc) setPictureTool({ tool, page, entry, doc: pdfDoc })
  }
  const pictureItems = (page: number) => [
    { label: t('picture.info'), run: () => openPictureTool('info', page) },
    ...(chromeless ? [] : [
      { label: t('picture.resize'), run: () => openPictureTool('resize', page) },
      { label: t('picture.crop'), run: () => openPictureTool('crop', page) },
      { label: t('picture.save'), run: () => { void handleSaveOriginal(page) } },
    ]),
  ]
  const pictureLabels = pictureItems(1).map(i => i.label)
  const applyPictureEdit = async (page: number, r: { entry: ImageSetEntry; size: Size; edit: PictureEdit; natural: Size }) => {
    if (!images) return
    const [{ manifestFile }, { replaceEntry }, { remapForEdit }] = await Promise.all([
      import('./services/imageSet'), import('./services/imageSetOps'), import('./services/imageEdit'),
    ])
    recordEdit()
    replaceAnnotations(remapForEdit(annotationsRef.current, page, r.edit, r.natural))
    stayOnPage.current = page
    setCurrentPage(page)
    setFile(manifestFile(images.name, replaceEntry(images.entries, page, r.entry), page - 1))
    setPictureTool(null)
    showToast(t('crop.done', { w: r.size.width, h: r.size.height }))
  }

  // The padlock decides *what saving will do*; it does not save. Otherwise one
  // click meant both "put a password on this" and "write a file now", and there
  // was no way to change your mind about the first without doing the second.
  const handlePassword = useCallback(() => {
    if (savePassword) {
      setChosenPassword({ from: documentPassword, value: null })
      showToast(t('password.willRemove'))
      return
    }
    setAskEncryptPassword(true)
  }, [savePassword, documentPassword, showToast])

  // Page CRUD ops: when one succeeds we rewrite `file`, remap annotations,
  // and jump the viewer back to page 1 (the user's edits change the layout
  // so previous scroll position is meaningless).
  const handlePageOpResult = useCallback((newBytes: ArrayBuffer, pageMapping: Map<number, number>) => {
    if (signed) setToast({ id: Date.now(), message: t('sign.brokenByEdit') })
    recordEdit()
    remapAnnotations(pageMapping)
    const name = file?.name ?? 'document.pdf'
    setFile(new File([newBytes], name, { type: 'application/pdf' }))
    setCurrentPage(1)
    setScrollToPage(1)
  }, [recordEdit, remapAnnotations, file, signed])

  // An image collection edited: its new list replaces it, as new bytes replace
  // a PDF. The reader stays on the picture they were looking at.
  const handleImagesOpResult = useCallback((next: File, pageMapping: Map<number, number>) => {
    recordEdit()
    remapAnnotations(pageMapping)
    setFile(next)
    const stay = pageMapping.get(currentPageRef.current) ?? 1
    setCurrentPage(stay)
    setScrollToPage(stay)
  }, [recordEdit, remapAnnotations])

  const {
    isPageOperating,
    handleDeletePages,
    handleInsertBlankPage,
    handleInsertFromPdf,
    handleReorderPages,
    handleInsertImages,
  } = usePageOperations({
    fileBytes, documentPassword, bytesUnavailable: pageEditUnavailable, onResult: handlePageOpResult,
    onError: err => showToast(errorMessage(err)),
    imageDoc: kind === 'image' ? pdfDoc : null,
    onImagesResult: handleImagesOpResult,
  })

  // ── Warm the viewer chunks once the shell is on screen ────────────────────
  // See prefetchViewerChunks: this is what stops "open a PDF" from paying a
  // second download. Scheduled off the critical path so it never competes with
  // the first paint, but early enough to win the race against the user.
  useEffect(() => {
    const ric = window.requestIdleCallback
    if (ric) {
      const id = ric(() => prefetchViewerChunks(), { timeout: 1500 })
      return () => window.cancelIdleCallback?.(id)
    }
    const t = window.setTimeout(prefetchViewerChunks, 200) // Safari / older WebKit
    return () => window.clearTimeout(t)
  }, [])

  // ── Window title + raw bytes ───────────────────────────────────────────────
  useEffect(() => {
    if (!file) {
      // Resetting derived state when the source `file` prop clears is the
      // intended use of an effect here, not a render-cascade bug.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setFileBytes(null)
      document.title = 'WZ Reader'
      return
    }
    // Too large to hold: it is paged in by range for viewing, so there are no
    // bytes to keep for saving. Said now, rather than at the first save.
    if (isLargeDocument(file)) {
      setFileBytes(null)
      showToast(t('doc.tooLargeToEdit', { limit: EAGER_DOCUMENT_LIMIT_LABEL }))
      return
    }
    let cancelled = false
    readAll(file)
      .then(buf => { if (!cancelled) setFileBytes(buf) })
      // A file removed or rewritten after it was picked. Without this the
      // bytes stayed null and every later save silently did nothing.
      .catch((err: unknown) => {
        if (!cancelled) showToast(t('error.openFailed', { error: err instanceof Error ? err.message : String(err) }))
      })
    return () => { cancelled = true }
  }, [file, showToast])

  // Window title — marked while there are unsaved changes, as editors do.
  useEffect(() => {
    document.title = file ? `${unsaved ? '● ' : ''}WZ Reader - ${displayName}` : 'WZ Reader'
  }, [file, unsaved, displayName])

  // ── Ctrl+scroll → zoom ────────────────────────────────────────────────────
  // Around the pointer (utils/zoomAnchor.ts). The anchor is used by the zoom
  // change it was taken for, or not at all: a notch at the zoom limit changes
  // nothing, and its anchor must not move the view on a later button press.
  const zoomAnchorRef = useRef<{ anchor: ZoomAnchor; at: number } | null>(null)
  useLayoutEffect(() => {
    const a = zoomAnchorRef.current
    zoomAnchorRef.current = null
    if (a && performance.now() - a.at < 500) restoreZoomAnchor(a.anchor)
  }, [zoom])
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !(pdfDoc || flowDoc) || viewMode === 'fullscreen' || viewMode === 'grid') return
      e.preventDefault()
      const anchor = pdfDoc ? captureZoomAnchor(e.clientX, e.clientY) : null
      zoomAnchorRef.current = anchor && { anchor, at: performance.now() }
      const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP
      setZoom(z => +(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z + delta)).toFixed(2)))
    }
    // On <main>, not window: a non-passive wheel listener makes every scroll
    // wait for the handler, and only the document area needs preventDefault.
    const el = mainRef.current
    if (!el) return
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [pdfDoc, flowDoc, viewMode])

  // ── Scroll-pin guard ──────────────────────────────────────────────────────
  // The app shell (documentElement / body / #root / <main>) must never scroll —
  // only the inner PDF container does. But browser behaviours like
  // scrollIntoView on a focused input, a selected text node, or a clicked
  // annotation can scroll an overflow-hidden ancestor *programmatically*,
  // which pushes the ActionBar off-screen and spawns a phantom window
  // scrollbar. This capture-phase listener resets any such stray scroll to 0
  // the instant it happens, regardless of the trigger.
  // Tag the root element when running inside Electron so CSS can opt in to
  // window-drag regions and reserve space for the OS title-bar overlay.
  useEffect(() => {
    if (window.electronAPI) document.documentElement.classList.add('is-electron')
  }, [])

  useEffect(() => {
    const pin = () => {
      const de = document.documentElement
      if (de.scrollTop) de.scrollTop = 0
      if (de.scrollLeft) de.scrollLeft = 0
      if (document.body.scrollTop) document.body.scrollTop = 0
      if (document.body.scrollLeft) document.body.scrollLeft = 0
      const main = document.querySelector('main')
      if (main) {
        if (main.scrollTop) main.scrollTop = 0
        if (main.scrollLeft) main.scrollLeft = 0
      }
    }
    // Capture phase so we run before the scroll settles visually.
    window.addEventListener('scroll', pin, true)
    return () => window.removeEventListener('scroll', pin, true)
  }, [])

  // ── Surface OCR engine errors as a Toast ──────────────────────────────────
  useEffect(() => {
    if (ocr.ocrError) {
      // Keep the localized headline but append the underlying cause so failures
      // on platforms we can't easily inspect (e.g. iOS Safari) are diagnosable.
      const prefix = 'OCR engine failed to load: '
      const detail = ocr.ocrError.startsWith(prefix) ? ocr.ocrError.slice(prefix.length) : ocr.ocrError
      // eslint-disable-next-line react-hooks/set-state-in-effect -- surfacing an engine error as a toast is the effect's purpose
      showToast(`${t('ocr.engineError')}: ${detail}`)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocr.ocrError])

  // ── Scroll to the active search match ─────────────────────────────────────
  // Navigate to the match's page (reusing the single-view scroll mechanism);
  // PdfTextLayer then scrolls the exact match span into view.
  const activeMatchPage = search.active?.page ?? null
  useEffect(() => {
    if (activeMatchPage == null) return
    // Navigating to the active match is an intentional effect-driven action,
    // not a render-cascade smell. Re-runs when the active index changes (even
    // to the same page), so repeated matches on one page still re-scroll.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setViewMode(v => (v === 'single' ? v : 'single'))
    // One scroller per navigation. When the match's page is already rendered in
    // single view, PdfTextLayer has just started a smooth scroll to the match
    // itself (child effects run before this one). Jumping to the page as well
    // started a second smooth scroll 50 ms later that cancelled it — traced:
    // scrollIntoView at 4 ms, scrollBy at 62 ms, view back at the page top. Zoomed
    // in, 27 of 40 "next" presses left the match off screen. Only a page whose
    // text layer is not there yet needs the jump; once it mounts, the layer
    // scrolls to the match.
    if (document.querySelector(`#pdf-single-container #pdf-page-${activeMatchPage} .wz-search-hl-active`)) return
    setScrollToPage(activeMatchPage)
  }, [activeMatchPage, search.activeIndex])

  // ── File loading ──────────────────────────────────────────────────────────

  /** Reset state and load a PDF File object into the viewer. */
  // These hooks return a fresh object every render; only their member functions
  // are stable. Depending on the objects re-registered the Electron open-file
  // listeners and the global keydown listener on every render.
  const clearSearch = search.clear
  const clearFlowSearch = flowSearch.clear
  // Which reading is current. Stopping bumps it, so text still being gathered
  // for a reading (a long PDF, a sheet part) is dropped when it arrives
  // instead of being spoken over the document opened meanwhile.
  const readingSeq = useRef(0)
  const ttsStop = tts.stop
  const stopTts = useCallback(() => { readingSeq.current++; ttsStop() }, [ttsStop])
  const openDocument =useCallback((f: DocumentFile, filePath?: string) => {
    setFile(f)
    // Listed on the start screen next time. Paths only, and only files that
    // came from disk (not URLs, attachments or an embedded viewer's bytes).
    if (filePath) void window.electronAPI?.addRecentFile?.(filePath).catch(() => {})
    // A picture opened from disk brings its folder along (services/imageSet.ts).
    if (filePath) rememberPath(f, filePath)
    // A new document starts clean: no annotations carried over from the last
    // one (they used to be — the previous file's stamps landed on the same
    // page numbers of the next), no history to undo into it, nothing unsaved.
    replaceAnnotations([])
    resetHistory()
    setSavedState({ file: f, annotations: [] })
    setMarkdownDirty(false)
    setOpenedDoc({ file: f, path: filePath })
    recoveryKeyRef.current = newRecoveryKey()
    setActiveMode(null)
    setPendingStamp(null)
    setPendingSignature(null)
    setRotation(0)
    // From the top: the page counter (and, for pictures, the name in the
    // title) used to carry the last document's page number over.
    setCurrentPage(1)
    setViewMode('single')
    setShowSearch(false)
    clearSearch()
    clearFlowSearch()
    // Reading belongs to the document that was open. Left running it keeps
    // speaking the old text over the new document, and the highlight hunts for
    // sentences that are no longer on screen.
    stopTts()
  }, [setActiveMode, clearSearch, clearFlowSearch, stopTts, replaceAnnotations, resetHistory])

  // ── Digital signatures ────────────────────────────────────────────────────
  const [showSignatures, setShowSignatures] = useState(false)
  const [signDialog, setSignDialog] = useState<{ busy: boolean; error: string | null } | null>(null)
  // A certificate opened and waiting for the box a visible signature goes in.
  const pendingSign = useRef<{ key: import('./services/pdfSignatures').SigningKey; reason: string; location: string } | null>(null)
  const signAndSave = useCallback(async (
    sign: { key: import('./services/pdfSignatures').SigningKey; reason: string; location: string },
    visible?: { page: number; rect: { x: number; y: number; width: number; height: number } },
  ) => {
    const { pickSaveTarget, saveBlobTo } = await import('./utils/download')
    const base = (file?.name ?? 'document').replace(/\.[^.]+$/, '')
    const name = `${base}_signed.pdf`
    // Asked first, while the click still counts as the reader's.
    const target = await pickSaveTarget(name, { description: t('export.originalType', { ext: 'PDF' }), accept: { 'application/pdf': ['.pdf'] } })
    if (target.kind === 'canceled') return
    try {
      const [{ signPdf }, { embedTextFont }] = await Promise.all([import('./services/pdfSignatures'), import('./services/pdfExporter')])
      const pdf = await pdfForSigning()
      const now = new Date()
      const lines = [t('sign.signedBy', { name: sign.key.name }), now.toLocaleString(LANG === 'ko' ? 'ko-KR' : 'en-US'), ...(sign.reason ? [sign.reason] : [])]
      const signed = await signPdf(pdf, {
        key: sign.key, reason: sign.reason || undefined, location: sign.location || undefined, now,
        visible: visible ? { ...visible, lines } : undefined, embedFont: embedTextFont,
      })
      if (!(await saveBlobTo(target, new Blob([signed as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), name))) return
      // The signed file is now the document: its marks are in it.
      openDocument(new File([signed as Uint8Array<ArrayBuffer>], name, { type: 'application/pdf' }))
      setShowSignatures(true)
      showToast(t('sign.done', { name }))
    } catch (err) {
      showToast(t('sign.failed', { error: errorMessage(err) }))
    }
  }, [file, pdfForSigning, openDocument, showToast])
  const startSigning = useCallback(async (input: { file: File; password: string; reason: string; location: string; visible: boolean }) => {
    if (savePassword) { setSignDialog({ busy: false, error: t('sign.noPassword') }); return }
    setSignDialog({ busy: true, error: null })
    try {
      const { readPfx, CertificateFileError } = await import('./services/pdfSignatures')
      let key
      try {
        key = await readPfx(await input.file.arrayBuffer(), input.password)
      } catch (err) {
        const kind = err instanceof CertificateFileError ? err.kind : 'unsupported'
        setSignDialog({ busy: false, error: t(`sign.error.${kind}`) })
        return
      }
      const sign = { key, reason: input.reason.trim(), location: input.location.trim() }
      setSignDialog(null)
      if (input.visible) {
        pendingSign.current = sign
        setActiveMode('signArea')
        showToast(t('sign.dragHint'))
      } else {
        await signAndSave(sign)
      }
    } catch (err) {
      setSignDialog({ busy: false, error: errorMessage(err) })
    }
  }, [savePassword, setActiveMode, showToast, signAndSave])
  const onSignArea = useCallback((page: number, rect: { x: number; y: number; width: number; height: number }) => {
    const sign = pendingSign.current
    if (!sign) return
    pendingSign.current = null
    setActiveMode(null)
    void signAndSave(sign, { page, rect })
  }, [setActiveMode, signAndSave])


  // Opening another document over unsaved changes asks first. Read through a
  // ref so the open-file listeners registered with this callback don't have to
  // be re-registered every time the document is edited.
  const unsavedRef = useRef(unsaved)
  useLayoutEffect(() => { unsavedRef.current = unsaved })
  useLayoutEffect(() => { currentPageRef.current = currentPage })

  // A new document starts at its top. The page list is the same scroll
  // container from one document to the next, so the last one's position used
  // to carry over — and with it the page counter (a 3-page ZIP opened after a
  // 9-page folder showed "3 / 3").
  useEffect(() => {
    document.getElementById('pdf-single-container')?.scrollTo({ top: 0 })
  }, [pdfDoc])

  // A picture opened from its folder opens at itself, not at the folder's
  // first picture — by a jump, not a smooth scroll: gliding down mounted every
  // page on the way, and each started reading its file (a 40th photo on a
  // network drive showed after 20 s, behind the 39 above it).
  const instantScrollRef = useRef(false)
  useEffect(() => {
    if (!pdfDoc) return
    // An edited (or undone) collection reopens on the picture it was left at.
    const to = Math.min(kind === 'image' ? stayOnPage.current ?? startPage : startPage, pdfDoc.numPages)
    stayOnPage.current = null
    if (to <= 1) return
    // After the fit zoom has settled (debounced in useFitZoom): scrolling first
    // and resizing every page after it lands somewhere else.
    const timer = setTimeout(() => {
      instantScrollRef.current = true
      setCurrentPage(to)
      setScrollToPage(to)
    }, 300)
    return () => clearTimeout(timer)
  }, [pdfDoc, startPage, kind])
  // What waits on the "save / don't save / cancel" answer: opening another
  // document, or restarting to install an update.
  const [pendingLeave, setPendingLeave] = useState<{ reason: 'open' | 'update' | 'close'; proceed: () => void } | null>(null)
  // Every way of opening a document ends here — a picked or dropped file,
  // `?url=`, a mail attachment — so this is where private mode refuses them.
  // The designated document is opened through `openDocument` directly.
  const lockedRef = useRef(locked)
  useLayoutEffect(() => { lockedRef.current = locked })
  // ── Tabs ──────────────────────────────────────────────────────────────────
  // After PdfCraft's tabs: each open document keeps its own state. The one in
  // front lives in App's state as before; the others are snapshots of it —
  // file, marks, undo stacks, saved state, where the reader was, OCR results,
  // unsaved Markdown — put back when their tab comes to the front (the
  // document itself is opened again, without asking for its password).
  const activeTabId = tabs.find(t => !t.snap)?.id ?? null
  // Applied once the restored document is open again (after its fit zoom).
  const pendingRestore = useRef<{ zoom: number; page: number; ocr: TabSnap['ocr'] } | null>(null)

  const snapshotCurrent = (): TabSnap | null => file ? {
    file, annotations, history: history.exportStacks(), savedState, markdownDirty,
    markdownText: markdownDirty ? getMarkdownText() : null,
    openedDoc, recoveryKey: recoveryKeyRef.current,
    zoom, rotation, viewMode: viewMode === 'fullscreen' ? 'single' : viewMode, page: currentPage, appMode,
    chosenPassword, ocr: ocr.ocrResults, unsaved,
  } : null

  const restoreSnap = (s: TabSnap) => {
    setFile(s.file)
    replaceAnnotations(s.annotations)
    history.importStacks(s.history)
    setSavedState(s.savedState)
    setMarkdownDirty(s.markdownDirty)
    setRecoveredMarkdown(s.markdownText !== null ? { file: s.file, text: s.markdownText } : null)
    setOpenedDoc(s.openedDoc)
    recoveryKeyRef.current = s.recoveryKey
    setRotation(s.rotation)
    setViewMode(s.viewMode)
    setAppMode(s.appMode)
    setChosenPassword(s.chosenPassword)
    setActiveMode(null)
    setShowSearch(false)
    clearSearch(); clearFlowSearch(); stopTts()
    setCurrentPage(s.page)
    pendingRestore.current = { zoom: s.zoom, page: s.page, ocr: s.ocr }
  }

  useEffect(() => {
    const r = pendingRestore.current
    if (!r || !(pdfDoc || markdown || email || office)) return
    // After useFitZoom's debounced fit, which a reopened document triggers.
    const timer = setTimeout(() => {
      pendingRestore.current = null
      if (pdfDoc) {
        setZoom(r.zoom)
        if (r.ocr.size) ocr.restore(r.ocr)
        if (r.page > 1) { instantScrollRef.current = true; setScrollToPage(r.page) }
      }
    }, 200)
    return () => clearTimeout(timer)
  }, [pdfDoc, markdown, email, office, ocr])

  const switchTab = useCallback((id: string) => {
    const target = tabsRef.current.find(t => t.id === id)
    if (!target?.snap) return
    const snap = snapshotCurrent()
    setTabs(ts => ts.map(t => (t.snap === null ? { ...t, snap } : t.id === id ? { ...t, snap: null } : t)))
    restoreSnap(target.snap)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reads the state of this render on purpose
  }, [file, annotations, savedState, markdownDirty, openedDoc, zoom, rotation, viewMode, currentPage, appMode, chosenPassword, ocr.ocrResults, unsaved])

  /** Nothing open: the start screen. */
  const closeEverything = useCallback(() => {
    setFile(null)
    replaceAnnotations([])
    resetHistory()
    setSavedState({ file: null, annotations: [] })
    setMarkdownDirty(false)
    setRecoveredMarkdown(null)
    setOpenedDoc(null)
    recoveryKeyRef.current = newRecoveryKey()
    setActiveMode(null)
    setShowSearch(false)
    clearSearch(); clearFlowSearch(); stopTts()
    setTabs([])
  }, [replaceAnnotations, resetHistory, setActiveMode, clearSearch, clearFlowSearch, stopTts])

  const closeActiveTab = useCallback(() => {
    const list = tabsRef.current
    const at = list.findIndex(t => !t.snap)
    const rest = list.filter((_, i) => i !== at)
    const next = rest[Math.min(Math.max(at, 0), rest.length - 1)]
    if (!next?.snap) { closeEverything(); return }
    const snap = next.snap
    setTabs(rest.map(t => (t.id === next.id ? { ...t, snap: null } : t)))
    restoreSnap(snap)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- restoreSnap reads this render's setters only
  }, [closeEverything])

  const closeTab = useCallback((id: string) => {
    const tab = tabsRef.current.find(t => t.id === id)
    if (!tab) return
    if (tab.snap) {
      // A tab behind: unsaved work is asked about in front, where it can be saved.
      if (tab.snap.unsaved) {
        switchTab(id)
        setPendingLeave({ reason: 'close', proceed: closeActiveTab })
        return
      }
      setTabs(ts => ts.filter(t => t.id !== id))
      return
    }
    if (unsavedRef.current) setPendingLeave({ reason: 'close', proceed: closeActiveTab })
    else closeActiveTab()
  }, [switchTab, closeActiveTab])

  const loadPdfFile = useCallback((f: DocumentFile, filePath?: string) => {
    if (lockedRef.current) { showToast(t('private.cannotOpen')); return }
    // With a document open, another opens beside it, in a tab of its own —
    // nothing is replaced, so nothing needs saving first.
    if (file && !embed) {
      if (tabsRef.current.length >= MAX_TABS) { showToast(t('tabs.tooMany', { n: MAX_TABS })); return }
      const snap = snapshotCurrent()
      const id = crypto.randomUUID()
      setTabs(ts => [...(ts.length ? ts : [{ id: crypto.randomUUID(), snap: null }]).map(t => (t.snap === null ? { ...t, snap } : t)), { id, snap: null }])
      openDocument(f, filePath)
      return
    }
    if (tabsRef.current.length === 0) setTabs([{ id: crypto.randomUUID(), snap: null }])
    if (unsavedRef.current) setPendingLeave({ reason: 'open', proceed: () => openDocument(f, filePath) })
    else openDocument(f, filePath)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- snapshotCurrent reads this render's state
  }, [openDocument, showToast, file, embed, annotations, savedState, markdownDirty, openedDoc, zoom, rotation, viewMode, currentPage, appMode, chosenPassword, ocr.ocrResults, unsaved])

  // Ctrl+Tab / Ctrl+Shift+Tab move between tabs, Ctrl+W or Ctrl+F4 closes one
  // (Ctrl+F4 is the Windows convention for closing a document window).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return
      const list = tabsRef.current
      const closeKey = e.key === 'F4' || e.key === 'w' || e.key === 'W' || e.code === 'KeyW'
      if (e.key === 'Tab' && list.length > 1) {
        e.preventDefault()
        const at = list.findIndex(t => !t.snap)
        const next = list[(at + (e.shiftKey ? list.length - 1 : 1)) % list.length]
        switchTab(next.id)
      } else if (closeKey && !e.shiftKey && list.length > 0) {
        e.preventDefault()
        const active = list.find(t => !t.snap)
        if (active) closeTab(active.id)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [switchTab, closeTab])

  // Restart to install a downloaded update. Unsaved work is settled first: the
  // installer is started before the app quits and closes it regardless, so the
  // window-close prompt would come too late to save anything. `leavingRef`
  // then lets the window go without asking again.
  const leavingRef = useRef(false)
  const { install: installUpdate } = update
  const restartToUpdate = useCallback(() => {
    const go = () => {
      leavingRef.current = true
      installUpdate().then(started => { if (!started) leavingRef.current = false }, () => { leavingRef.current = false })
    }
    if (unsavedRef.current) setPendingLeave({ reason: 'update', proceed: go })
    else go()
  }, [installUpdate])

  /** Main upload handler — accepts PDF and HWP/HWPX files. */
  const handleUpload = useCallback((f: File) => {
    if (!classifyDocFile(f).supported) {
      showToast(t('error.pdfOnly'))
      return
    }
    loadPdfFile(f, window.electronAPI?.pathForFile?.(f) || undefined)
  }, [loadPdfFile, showToast])

  /**
   * Several files picked or dropped together. Two or more pictures become one
   * collection — the way to gather photos from different places into one PDF;
   * otherwise the first file opens as before.
   */
  const handleUploadMany = useCallback((files: File[]) => {
    const pictures = files.filter(f => classifyDocFile(f).isImage && !/\.zip$/i.test(f.name))
    if (files.length < 2 || pictures.length < 2) { if (files[0]) handleUpload(files[0]); return }
    import('./services/imageSet')
      .then(({ collectionForFiles }) => collectionForFiles(pictures))
      .then(collection => loadPdfFile(collection))
      .catch(err => showToast(errorMessage(err)))
  }, [handleUpload, loadPdfFile, showToast])

  /**
   * Open a document by path — the OS handing one over, or a recent document on
   * the start screen. Resolves false when it could not be opened.
   */
  const openPath = useCallback(async (filePath: string): Promise<boolean> => {
    const api = window.electronAPI
    if (!api) return false
    const release = holdFullSpeed()
    if (/\.hwpx?$/i.test(filePath)) void import('./services/hwpEngine').then(m => m.warmHwp()).catch(() => undefined)
    try {
      // Size first. A document too large to hold is paged in by range rather
      // than copied whole into this process — reading it whole is what used
      // to fail at 500 MB (see services/documentSource).
      const { size } = await api.statFile(filePath)
      if (size > EAGER_DOCUMENT_MAX_BYTES) {
        loadPdfFile(pathFile(filePath, size), filePath)
        return true
      }
      const data = await api.readFile(filePath)
      const name = filePath.split(/[/\\]/).pop() ?? 'document.pdf'
      // No MIME type: the name carries the extension and detectDocType reads
      // the bytes anyway. Hard-coding application/pdf mislabelled every
      // non-PDF the OS handed us.
      loadPdfFile(new File([data], name), filePath)
      return true
    } catch (err) {
      console.error('Failed to open file:', err)
      showToast(t('error.openFailed', { error: errorMessage(err) }))
      return false
    } finally {
      release()
    }
  }, [loadPdfFile, showToast])

  // ── Crash recovery: what the last session left unsaved ────────────────────
  const [recoveryItems, setRecoveryItems] = useState<RecoveryItem[]>([])
  useEffect(() => {
    const api = window.electronAPI
    if (!api?.recoveryList || queryParam('cli') !== null) return
    let cancelled = false
    api.recoveryList().then(items => { if (!cancelled) setRecoveryItems(items) }, () => {})
    return () => { cancelled = true }
  }, [])

  /**
   * Reopen an autosaved document as it was: its bytes (as edited), its stamps
   * and signatures, the Markdown being written — unsaved, at its old path, and
   * under its old key, so the next autosave replaces the entry instead of
   * adding one and a save or a normal quit clears it.
   */
  const recoverDocument = useCallback(async (key: string) => {
    const api = window.electronAPI
    if (!api?.recoveryRead) return
    let got: Awaited<ReturnType<NonNullable<typeof api.recoveryRead>>>
    try { got = await api.recoveryRead(key) } catch { got = null }
    if (!got) { showToast(t('recovery.failed', { name: key })); return }
    const { entry, body } = got
    let bytes = body
    if (!bytes && entry.path) {
      try { bytes = await api.readFile(entry.path) } catch { bytes = null }
    }
    if (!bytes) { showToast(t('recovery.failed', { name: entry.name })); return }
    const { unpackImageSet } = await import('./services/imageSetRecovery')
    let pictures: ReturnType<typeof unpackImageSet>
    try { pictures = unpackImageSet(bytes) } catch { showToast(t('recovery.failed', { name: entry.name })); return }
    const f = pictures?.file ?? new File([bytes], entry.name)
    const restore = () => {
      openDocument(f, entry.path)
      recoveryKeyRef.current = entry.key
      replaceAnnotations(entry.annotations as Annotation[])
      // Edited pages: the bytes are not what is on disk, so it is unsaved even
      // with no annotations.
      if (entry.modified) {
        // Of a collection the list it had on disk is known, so saving still
        // means saving the edited picture, not a PDF of the folder.
        const before = pictures?.saved ? new File([], entry.name) : null
        if (before) entriesOfFile.set(before, pictures!.saved!)
        setSavedState(s => ({ ...s, file: before }))
      }
      setRecoveredMarkdown(entry.markdownText !== undefined ? { file: f, text: entry.markdownText } : null)
      // Claim the entry for this process now, or a normal quit before the next
      // autosave would leave it to be offered again.
      void api.recoverySave?.({
        key: entry.key, name: entry.name, path: entry.path, modified: entry.modified,
        annotations: entry.annotations, markdownText: entry.markdownText,
      }, null).catch(() => {})
      showToast(t('recovery.restored', { name: entry.name }))
    }
    if (unsavedRef.current) setPendingLeave({ reason: 'open', proceed: restore })
    else restore()
  }, [openDocument, replaceAnnotations, showToast])

  // ── Open from URL (+ embed ?url= auto-open) ───────────────────────────────
  const { showUrlModal, setShowUrlModal, urlLoading, urlError, handleOpenUrl } =
    useOpenUrl(loadPdfFile, showToast, privateMode.status === 'off')

  // ── Private mode: the one document the server designates ──────────────────
  const privateDocument = useMemo(() => {
    if (privateMode.status !== 'on') return null
    return pickPrivateDocument(privateMode.config, queryParam('doc'))
  }, [privateMode])
  const [privateLoadError, setPrivateLoadError] = useState<string | null>(null)
  useEffect(() => {
    if (!privateDocument) return
    let cancelled = false
    fetch(privateDocument.url)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.arrayBuffer()
      })
      .then(bytes => { if (!cancelled) openDocument(new File([bytes], privateDocument.name)) })
      .catch(err => {
        if (!cancelled) setPrivateLoadError(t('private.loadFailed', { error: errorMessage(err) }))
      })
    return () => { cancelled = true }
  }, [privateDocument, openDocument])
  const privateMessage = privateMode.status === 'error' ? t('private.configFailed')
    : privateMode.status === 'on' && !privateDocument ? t('private.unknownDocument')
      : privateLoadError
  // Printing is "save as PDF" as well, so where it is not allowed the browser's
  // own print of the page comes out blank (index.css).
  useEffect(() => {
    if (canPrint) return
    document.documentElement.setAttribute('data-wz-no-print', '')
    return () => document.documentElement.removeAttribute('data-wz-no-print')
  }, [canPrint])

  // ── Electron: open-file (file association / CLI arg) ──────────────────────
  // Launched with a document (`?open=1`, set by the main process): the path
  // only arrives once the page has loaded, and reading the file takes a moment
  // more. The start screen used to flash up for that whole time, so until the
  // open settles the window says "opening…" instead. A deadline keeps a lost
  // message from leaving it there.
  const [openingAtLaunch, setOpeningAtLaunch] = useState(() => {
    try { return new URLSearchParams(window.location.search).has('open') } catch { return false }
  })
  useEffect(() => {
    if (!openingAtLaunch) return
    const id = window.setTimeout(() => setOpeningAtLaunch(false), OPENING_AT_LAUNCH_DEADLINE_MS)
    return () => window.clearTimeout(id)
  }, [openingAtLaunch])
  useEffect(() => {
    const cleanup = window.electronAPI?.onOpenFile(filePath => {
      void openPath(filePath).finally(() => setOpeningAtLaunch(false))
    })
    return () => { cleanup?.() }
  }, [openPath])

  // ── Electron: viewer-exe mode — the document carried inside the exe ──────
  // Any format, under its own name: Markdown, mail and CSV have no signature,
  // so the name is what tells the loader what they are.
  useEffect(() => {
    const cleanup = window.electronAPI?.onOpenEmbeddedDocument((bytes: ArrayBuffer, name: string) => {
      loadPdfFile(new File([bytes], name))
    })
    return () => { cleanup?.() }
  }, [loadPdfFile])

  // ── Scroll to page after grid → single switch ─────────────────────────────
  useEffect(() => {
    if (viewMode === 'single' && scrollToPage !== null) {
      // A document that has only just opened may not have laid its pages out
      // yet; the target is looked for again for a moment rather than given up
      // on — a picture opened from its folder used to land on the first one.
      let tries = 0
      let timer: ReturnType<typeof setTimeout>
      const attempt = () => {
        const el = document.getElementById(`pdf-page-${scrollToPage}`)
        const container = document.getElementById('pdf-single-container')
        if ((!el || !container) && ++tries < 40) { timer = setTimeout(attempt, 50); return }
        // Scroll ONLY the dedicated scroll container. el.scrollIntoView()
        // walks up and scrolls every scrollable ancestor — including the
        // overflow-hidden #root/main — which pushes the ActionBar off-screen
        // and leaves a phantom gap + horizontal scrollbar. scrollBy on the
        // container alone keeps the rest of the layout pinned.
        if (el && container) {
          const delta = el.getBoundingClientRect().top - container.getBoundingClientRect().top
          container.scrollBy({ top: delta, behavior: instantScrollRef.current ? 'instant' : 'smooth' })
        }
        instantScrollRef.current = false
        setScrollToPage(null)
      }
      timer = setTimeout(attempt, 50)
      return () => clearTimeout(timer)
    }
  }, [viewMode, scrollToPage])

  // ── View mode handlers ────────────────────────────────────────────────────
  const handleAppModeChange = useCallback((mode: AppMode) => {
    setAppMode(mode)
    if (mode === 'editor') {
      setViewMode(prev => prev === 'fullscreen' ? 'single' : prev)
      // Editing is page work — reordering, inserting, deleting — so bring the
      // page list out with the tools. Only opened on the way IN: leaving editor
      // keeps whatever the user last chose, so a manual close isn't undone.
      setIsPanelOpen(true)
    }
  }, [])

  /** Presentation mode, opening on `startPage` in the layout the reader was in. */
  const enterFullscreen = useCallback((startPage: number) => {
    prevViewModeRef.current = viewMode
    setFullscreenLayout(viewMode === 'spread' ? 'spread' : 'single')
    setFullscreenStartPage(startPage)
    setViewMode('fullscreen')
  }, [viewMode])

  const handleViewModeChange = useCallback((mode: ViewMode) => {
    if (mode === 'fullscreen') enterFullscreen(1)
    else setViewMode(mode)
  }, [enterFullscreen])

  const handleGridPageClick = useCallback((pageNumber: number) => {
    setScrollToPage(pageNumber)
    setViewMode('single')
  }, [])

  const handleFullscreenExit = useCallback(() => {
    setViewMode(prevViewModeRef.current)
  }, [])

  // ── Reflowing documents (Markdown, mail) ──────────────────────────────────
  // They have no pages, so `useFitZoom` never runs for them and they would
  // inherit whatever the last PDF was fitted to — often ~0.5, which renders the
  // text microscopic. Reset when the kind changes; opening a second Markdown
  // file keeps the size the reader chose.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resetting display state on a document-kind change
    if (isFlowKind(kind)) setZoom(1)
  }, [kind])

  // Ctrl+P / the toolbar print button. The page-based path in `usePrint`
  // rasterises pages and can't do anything here, so reflowing documents print
  // their DOM instead — see services/htmlPrint.ts for why that's the better
  // output, not just the easier one.
  const handlePrintAny = useCallback(async () => {
    if (isFlowKind(kind)) try {
      // Word, PowerPoint, sheets: printed on the paper their PDF uses — a slide
      // per sheet at the slide's size, Word pages at their own size and margins.
      // Markdown and mail: their text on A4, as "Save as PDF" writes it.
      const [{ canSaveOfficePdf, officeJobToPdf, printOfficeJob }, { FLOW_PRINT_ATTR }] = await Promise.all([
        import('./services/officePdf'), import('./services/htmlPrint'),
      ])
      const officeView = officeHandleRef.current
      let job: PdfJob | null = null
      if (isOfficeKind(kind)) {
        if (officeView) job = await officeView.pdfJob()
      } else {
        const source = document.querySelector<HTMLElement>(`[${FLOW_PRINT_ATTR}]`)
        if (source) job = (await import('./services/officePdfJobs')).flowPdfJob(source)
      }
      if (job && job.pieces === 1) {
        // The desktop app shows the same preview a PDF gets — of the PDF this
        // job makes — and prints the job itself, so paper gets text. The web
        // build goes to the browser's dialog, which has a preview of its own.
        const ready = job
        if (canSaveOfficePdf()) { void previewThenPrint(() => officeJobToPdf(ready), choice => printOfficeJob(ready, choice)); return }
        if (isOfficeKind(kind)) { await printOfficeJob(job); return }
      } else if (job) {
        // Too many rows for one print layout; the rows on screen are printed,
        // and the PDF save is the way to all of them.
        showToast(t('office.printLarge'))
      }
      const { printFlowDoc } = await import('./services/htmlPrint')
      if (await printFlowDoc()) return
    } catch (err) {
      // Building the print layout can fail (a chunk, a sheet's worker); it
      // used to be an unhandled rejection and a print button that did nothing.
      console.error('[print] failed:', err)
      showToast(t('print.prepareFailed', { error: errorMessage(err) }))
      return
    }
    handlePrint()
  }, [kind, handlePrint, previewThenPrint, showToast])

  useEffect(() => {
    if (!isFlowKind(kind)) return
    const onPrint = () => { handlePrintAny() }
    document.addEventListener('wz-print', onPrint)
    return () => document.removeEventListener('wz-print', onPrint)
  }, [kind, handlePrintAny])

  const handleRotateLeft = useCallback(() => {
    // +270 rather than -90: the modulo of a negative number is negative in JS,
    // which would leave rotation at -90 and break every `rotation === 90` test.
    setRotation(r => (r + 270) % 360)
  }, [])

  const handleRotate = useCallback(() => {
    setRotation(r => (r + 90) % 360)
  }, [])

  // ── Annotation helpers ────────────────────────────────────────────────────
  /** Arm the stamp tool. It stays armed after each stamp until Esc or 선택. */
  const armStamp = useCallback((stamp: PendingStamp) => {
    setPendingStamp(stamp)
    setActiveMode('stamp')
    showToast(t('stamp.armed'))
  }, [setActiveMode, showToast])

  const { presetSize, upload: uploadStamp, remove: removeSavedStamp } = stampLibrary
  const handleStampSelect = useCallback(async (src: string, presetId?: string) => {
    const size = (presetId && await presetSize(presetId).catch(() => null)) || DEFAULT_PRESET_STAMP_SIZE
    armStamp({ src, presetId, ...size })
  }, [armStamp, presetSize])

  const handleSavedStampSelect = useCallback((stamp: SavedStamp) => {
    armStamp({ src: stamp.src, presetId: customKey(stamp.id), width: stamp.width, height: stamp.height })
  }, [armStamp])

  /** An uploaded image joins "내 도장" and is armed straight away. */
  const handleStampUpload = useCallback(async (f: File) => {
    try {
      handleSavedStampSelect(await uploadStamp(f))
    } catch (err) {
      showToast(t('stamp.uploadFailed', { error: errorMessage(err) }))
    }
  }, [uploadStamp, handleSavedStampSelect, showToast])

  const handleAnnotationAdd = useCallback((annotation: OmitId<Annotation>) => {
    addAnnotation(annotation)
    // Pen / rectangle are volatile — stay in drawing mode for continuous strokes.
    if (isVolatile(annotation)) return
    // A highlight keeps its tool armed (addAnnotation does that); a note just
    // placed stays selected, so its pop-over opens ready to type in.
    if (isTextMarkup(annotation) || annotation.type === 'note' || annotation.type === 'fill') return
    // A stamp keeps the tool armed, like Adobe's: the next click stamps again,
    // on this page or the next. The stamp just placed is selected (addAnnotation
    // does that), so it can be resized at once — and that size is kept.
    // (addAnnotation keeps the mode for a stamp; setActiveMode here would
    // also clear the selection and hide the new stamp's resize handles.)
    if (annotation.type === 'stamp') return
    setPendingStamp(null)
    setPendingSignature(null)
    setActiveMode('select')
  }, [addAnnotation, setActiveMode])

  const handleWatermarkConfirm = useCallback((settings: WatermarkSettings) => {
    addAnnotation({
      type: 'watermark',
      page: 1,
      x: 0, y: 0, width: 0, height: 0,
      rotation: settings.rotation,
      text: settings.text,
      opacity: settings.opacity,
      fontSize: settings.fontSize,
      color: settings.color,
      allPages: true,
    })
    setShowWatermarkConfig(false)
    setActiveMode('select')
  }, [addAnnotation, setActiveMode])

  const handleZoomIn    = useCallback(() => setZoom(z => Math.min(+(z + ZOOM_STEP).toFixed(2), MAX_ZOOM)), [])
  const handleZoomOut   = useCallback(() => setZoom(z => Math.max(+(z - ZOOM_STEP).toFixed(2), MIN_ZOOM)), [])
  const handleZoomReset = useCallback(() => setZoom(1), [])
  const handleZoomSet   = useCallback((z: number) => setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, +z.toFixed(2)))), [])

  const handleDeleteSelected = useCallback(() => {
    if (selectedId) removeAnnotation(selectedId)
  }, [selectedId, removeAnnotation])

  const handleResetMarkups = useCallback(() => {
    clearMarkups()
    if (activeMode === 'pen' || activeMode === 'rectangle') setActiveMode(null)
  }, [clearMarkups, activeMode, setActiveMode])

  const handleSignatureClick   = useCallback(() => setShowSignaturePad(true), [])
  const handleWatermarkClick   = useCallback(() => setShowWatermarkConfig(true), [])

  const handleSignatureConfirm = useCallback((dataUrl: string) => {
    setPendingSignature(dataUrl)
    setShowSignaturePad(false)
    setActiveMode('signature')
  }, [setActiveMode])

  const handleSignatureCancel = useCallback(() => {
    setShowSignaturePad(false)
    setActiveMode('select')
  }, [setActiveMode])

  const handleWatermarkCancel = useCallback(() => {
    setShowWatermarkConfig(false)
    setActiveMode('select')
  }, [setActiveMode])

  // Double-clicking the empty viewer opens a file — but only when nothing is
  // open. It used to test `pdfDoc` alone, and Markdown and mail have none, so a
  // double-click meant to select a word in them threw up the file picker.
  // `!file` too: between picking a document and its loader reporting in there
  // is a render with no document and no loading flag, and the start screen
  // flashed up in it.
  const nothingOpen = !file && !pdfDoc && !email && markdown === null && !office && !isLoading && !error && !chromeless
  const handleMainDoubleClick = useCallback(() => {
    if (nothingOpen) fileInputRef.current?.click()
  }, [nothingOpen])

  // Ctrl+drag region OCR (in PdfPage) hands back the recognized text → clipboard.
  const handleRegionCopy = useCallback((text: string) => {
    if (!text) { showToast(t('region.noText')); return }
    navigator.clipboard?.writeText(text).then(
      () => showToast(t('region.copied')),
      () => showToast(t('region.copyFailed')),
    )
  }, [showToast])

  // One shape for the find bar, whichever engine is behind it. The DOM search
  // is synchronous, so it has no "searching" state to report.
  const flowResults = useMemo(() => flowSearch.snippets.map(snippet => ({ snippet })), [flowSearch.snippets])
  const pageResults = useMemo(() => search.matches.map(m => ({ page: m.page, snippet: m.snippet })), [search.matches])
  const findBar = flowDoc
    ? { ...flowSearch, progress: null, results: flowResults }
    : {
        total: search.matches.length,
        activeIndex: search.activeIndex,
        isSearching: search.isSearching,
        progress: search.progress,
        options: search.options,
        setOptions: search.setOptions,
        results: pageResults,
        select: search.select,
        run: search.run,
        next: search.next,
        prev: search.prev,
        clear: search.clear,
      }

  // ── Read aloud ───────────────────────────────────────────────────────────
  const [ttsPromptOpen, setTtsPromptOpen] = useState(false)
  // Set while a narrated video is being made (handleSaveSlideVideo); aborts it.
  const videoAbort = useRef<AbortController | null>(null)

  /** Read from the page in view to the end — where the reader actually is. */
  // The page each planned sentence came from (services/speechPages.ts), for
  // the follow effect below; null where the text has no pages.
  const [speechPages, setSpeechPages] = useState<number[] | null>(null)
  // A document read a part at a time (a big sheet; OfficeViewHandle.speechStream),
  // and which reading it belongs to, so a part arriving late is not added to
  // the next one.
  const [speechStream, setSpeechStream] = useState<SpeechStream | null>(null)
  const startReading = useCallback(async () => {
    const seq = ++readingSeq.current
    let raw = ''
    // Text by page, where there are pages: what lets a presentation turn the
    // page as it is read (see the follow effect below).
    let units: SpeechUnit[] | null = null
    // A deck with a script is read from the script (its speaker notes), from
    // the slide on screen on — see OfficeViewHandle.speechScript.
    const script = flowDoc ? officeHandleRef.current?.speechScript?.() ?? null : null
    // A sheet is read from its workbook, the whole of it from the row in
    // view: the DOM holds only the rows and columns drawn.
    const stream = flowDoc && !script ? officeHandleRef.current?.speechStream?.() ?? null : null
    if (script) {
      units = script
      // The highlight follows the sentence in the notes under each slide, so
      // they must be on screen to follow.
      setShowSlideNotes(true)
    } else if (stream) {
      // A failure is thrown to the caller, which says so; swallowed, it read
      // as "nothing to read".
      units = await stream.next()
      if (seq !== readingSeq.current) return
    } else if (flowDoc) {
      // The element the flow printer marks is exactly the readable body.
      const body = document.querySelector<HTMLElement>('[data-wz-flow-print]')
      const { textFromElement } = await import('./services/ttsSource')
      if (seq !== readingSeq.current) return
      raw = body ? textFromElement(body) : ''
    } else if (pdfDoc) {
      const { speechUnitsFromPages } = await import('./services/ttsSource')
      units = await speechUnitsFromPages(pdfDoc, kind, { from: currentPage, to: numPages }, {
        // A scanned page has an empty text layer; whatever OCR already
        // recognized there is the only thing there is to read.
        ocrRuns: page => {
          const result = ocr.ocrResults.get(page)
          return result && result.status === 'done' ? result.words : undefined
        },
      })
      // Gathering a long document takes a while; another may be open by now.
      if (seq !== readingSeq.current) return
    }

    if (units) raw = joinSpeechUnits(units)
    const { chunks } = planSpeech(raw)
    if (chunks.length === 0) {
      // A scanned page is the common case here, and "nothing to read" is a
      // dead end unless it also says what to do about it.
      const scanned = !flowDoc && ocr.ocrResults.size === 0
      showToast(t(scanned ? 'tts.needsOcr' : 'tts.noText'))
      return
    }
    setSpeechPages(units ? pagesForChunks(units, chunks) : null)
    setSpeechStream(stream)
    // The next part, planned like the first, with its pages added after the
    // first part's in step with the sentences.
    const more = stream
      ? async (): Promise<string[]> => {
          for (;;) {
            const part = await stream.next()
            if (seq !== readingSeq.current || part.length === 0) return []
            const next = planSpeech(joinSpeechUnits(part)).chunks
            if (next.length === 0) continue
            const pages = pagesForChunks(part, next)
            setSpeechPages(p => (p ? p.concat(pages) : pages))
            return next
          }
        }
      : undefined
    await tts.speak(chunks, more)
  }, [tts, flowDoc, pdfDoc, kind, currentPage, numPages, showToast, ocr.ocrResults])

  // ── A presentation turns the page as it is read ───────────────────────────
  // Outside fullscreen the view follows the highlight, which finds the
  // sentence on screen. A presentation shows one page or slide, and what is
  // being read is usually not on it (a deck's notes, the next PDF page), so it
  // follows the page each sentence was gathered from instead.
  const spokenPage = tts.status !== 'idle' && speechPages && tts.index >= 0
    ? speechPages[tts.index] ?? null
    : null
  const presentFollowPage = viewMode === 'fullscreen' ? spokenPage : null
  // Read a part at a time: the view says where the progress is (the sentences
  // handed over so far are not the document), and which element holds the
  // place being read, drawing it first if it is not.
  const readingStream = spokenPage !== null ? speechStream : null
  const speechProgress = readingStream && spokenPage !== null ? readingStream.fraction(spokenPage) : null
  const speechScope = useMemo(
    () => (readingStream && spokenPage !== null
      ? () => officeHandleRef.current?.speechTarget?.(spokenPage) ?? null
      : null),
    [readingStream, spokenPage],
  )
  useEffect(() => {
    // Slides: the slideshow is the Office view's; PDFs follow through
    // PdfViewer's `fullscreenFollowPage`.
    if (presentFollowPage !== null && office) officeHandleRef.current?.goTo(presentFollowPage)
  }, [presentFollowPage, office])

  const reportSpeechFailure = useCallback((err: unknown) => {
    console.error('read-aloud failed:', err)
    showToast(t('tts.failed', { error: err instanceof Error ? err.message : String(err) }))
  }, [showToast])

  const handleToggleSpeech = useCallback(async () => {
    if (tts.status !== 'idle') { stopTts(); return }
    // A narrated video is using the voice; reading as well would take turns
    // with it sentence by sentence and slow both.
    if (videoAbort.current) return
    try {
      // Checked here rather than on mount: sixteen stat() calls do not belong
      // on the startup path for a feature most sessions never touch.
      const status = await tts.refreshModel()
      if (!status?.ready) { setTtsPromptOpen(true); return }
      await startReading()
    } catch (err) {
      // Reached from a button, a key and the bar; an IPC or chunk-load failure
      // used to be an unhandled rejection and a button that seemed dead.
      reportSpeechFailure(err)
    }
  }, [tts, stopTts, startReading, reportSpeechFailure])

  const handleTtsDownload = useCallback(async () => {
    try {
      // A failed download keeps the prompt open: the reason is shown there,
      // and only there. Closing it (as this used to, success or not) left the
      // reader with a prompt that vanished and nothing said why.
      if (!await tts.download()) return
      setTtsPromptOpen(false)
      // Carry on into what the user actually asked for. Stopping here leaves
      // them staring at a finished download with nothing happening, having to
      // press the button a second time to get the thing they already requested.
      const status = await tts.refreshModel()
      if (status?.ready) await startReading()
    } catch (err) {
      setTtsPromptOpen(false)
      reportSpeechFailure(err)
    }
  }, [tts, startReading, reportSpeechFailure])

  /**
   * Save the pages selected in the panel as a new PDF.
   *
   * The destination is chosen FIRST, before the document is built. Picking a
   * file needs transient user activation — the permission the click granted,
   * which expires in a few seconds — and building a PDF out of a long document
   * can easily outlive it. See utils/download.ts.
   */
  const handleSavePages = useCallback(async (pageNums: number[]) => {
    if (pageNums.length === 0) return
    if (kind !== 'pdf') {
      if (!pdfDoc) return
      const suggested = `${stripDocExt(file?.name ?? 'document')}${pageSuffix(pageNums)}.pdf`
      const target = await pickSaveTarget(suggested, { description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } })
      if (target.kind === 'canceled') return
      try {
        const [{ exportHwpToPdf }, { doneOcrWords }] = await Promise.all([import('./services/pdfExporter'), import('./types/ocr')])
        const bytes = await exportHwpToPdf(pdfDoc, annotations, undefined, doneOcrWords(ocr.ocrResults), pageNums)
        const saved = await saveBlobTo(target, new Blob([bytes as BlobPart], { type: 'application/pdf' }), suggested)
        if (saved) showToast(t('panel.savedSelected', { n: pageNums.length }))
      } catch (err) {
        showToast(errorMessage(err))
      }
      return
    }
    if (!fileBytes) {
      if (bytesUnavailable) showToast(bytesUnavailable)
      return
    }
    const suggested = `${stripDocExt(file?.name ?? 'document')}${pageSuffix(pageNums)}.pdf`

    const target = await pickSaveTarget(suggested, {
      description: 'PDF document',
      accept: { 'application/pdf': ['.pdf'] },
    })
    if (target.kind === 'canceled') return

    const release = holdFullSpeed()
    try {
      // From what "save as PDF" would write, not the file as opened: the stamps,
      // comments and filled-in fields on those pages used to be left behind.
      const { extractPages } = await import('./services/pdfPageService')
      const bytes = await extractPages((await pdfForSigning()).slice().buffer, pageNums)
      const saved = await saveBlobTo(target, new Blob([bytes], { type: 'application/pdf' }), suggested)
      if (saved) showToast(t('panel.savedSelected', { n: pageNums.length }))
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    } finally {
      release()
    }
  }, [kind, pdfDoc, annotations, ocr.ocrResults, fileBytes, file, pdfForSigning, bytesUnavailable, showToast])

  // ── Word / PowerPoint / spreadsheet → PDF ──────────────────────────────────
  // The view lays its document out for paper (OfficeViewHandle.pdfJob) and the
  // main process prints that to PDF — text stays text. The web build has no
  // printToPDF, so it opens the print dialog on the same layout, where "Save as
  // PDF" is one of the destinations.
  const [savingOfficePdf, setSavingOfficePdf] = useState(false)
  // Work the reader started and may leave to run behind another window. Jobs
  // with no state of their own (comparing, saving a selection, finding what to
  // redact, a video) call holdFullSpeed themselves, as the loader does.
  useFullSpeed(ocr.isOcrRunning || isExporting || savingOfficePdf || isPrinting || isPageOperating
    || optimizing === true || redacting || !!signDialog?.busy || findBar.isSearching)
  // A ref, not the state: Ctrl+S held down, or pressed twice, must not start
  // a second save before the first has rendered its "saving" state — two
  // print layouts in the page at once each printed both documents.
  const officeSaveBusy = useRef(false)
  const saveOfficePdf = useCallback(async (view: OfficeViewHandle): Promise<boolean> => {
    // Everything is inside the try: the chunk, the web build's print layout
    // and the save picker can fail too, and used to fail without a word.
    try {
      const { canSaveOfficePdf, officeJobToPdf, printOfficeJob } = await import('./services/officePdf')
      if (!canSaveOfficePdf()) {
        await printOfficeJob(await view.pdfJob())
        return false
      }
      const suggested = `${stripDocExt(file?.name ?? 'document')}.pdf`
      // Asked first, while the click still counts as the reader's: a large
      // document can take longer to print than that permission lasts.
      const target = await pickSaveTarget(suggested, {
        description: 'PDF document',
        accept: { 'application/pdf': ['.pdf'] },
      })
      if (target.kind === 'canceled') return false
      setSavingOfficePdf(true)
      const job = await view.pdfJob()
      let lastShown = -1
      const bytes = await officeJobToPdf(job, fraction => {
        const percent = Math.floor(fraction * 100)
        if (job.pieces > 1 && percent < 100 && percent >= lastShown + 10) {
          lastShown = percent
          showToast(t('office.pdfProgress', { percent }))
        }
      })
      const saved = await saveBlobTo(target, new Blob([bytes as BlobPart], { type: 'application/pdf' }), suggested)
      if (saved) showToast(t('office.pdfSaved', { name: suggested }))
      return saved
    } catch (err) {
      console.error('Office PDF save failed:', err)
      showToast(t('office.pdfFailed', { error: errorMessage(err) }))
      return false
    } finally {
      setSavingOfficePdf(false)
    }
  }, [file, showToast])
  // ── A deck with speaker notes, recorded as a narrated video ─────────────────
  // services/slideVideo.ts makes it; this asks where, shows progress, saves.
  const [videoProgress, setVideoProgress] = useState<VideoProgress | null>(null)
  const canMakeVideo = office?.kind === 'pptx' && !!officePages?.hasNotes && !chromeless
    && !!window.electronAPI?.ttsSynthesizeBatch && !!window.electronAPI?.printToPdf && !!window.electronAPI?.pickVideoPath
  const handleSaveSlideVideo = useCallback(async () => {
    const view = officeHandleRef.current
    const api = window.electronAPI
    // Busy from the first moment: a second press while the save dialog was
    // still open used to ask for a second dialog ("File picker already active").
    if (!view || office?.kind !== 'pptx' || !api?.pickVideoPath || !api.writeVideoFile || videoAbort.current) return
    const controller = new AbortController()
    videoAbort.current = controller
    let release: (() => void) | undefined
    try {
      // The voice must be there before anything else is asked.
      try {
        const status = await tts.refreshModel()
        if (!status?.ready) { setTtsPromptOpen(true); return }
      } catch (err) {
        reportSpeechFailure(err)
        return
      }
      // The reader names the .mp4 in the app's own save dialog — one file, the
      // subtitles inside it. Asked before the long work, so the reader is not
      // kept waiting to be asked.
      const target = await api.pickVideoPath(`${stripDocExt(file?.name ?? 'presentation')}.mp4`)
      if (!target) return

      if (tts.status !== 'idle') stopTts()
      // Minutes of work that must not slow to a crawl when the reader switches
      // to another window (services/backgroundWork.ts); undone in `finally`.
      release = holdFullSpeed()
      setVideoProgress({ phase: 'preparing', slide: 0, slides: 0, sentence: 0, sentences: 0 })
      const [{ officeJobToPdf }, { pptxText }, { buildSlideVideo }] = await Promise.all([
        import('./services/officePdf'),
        import('./services/ooxmlText'),
        import('./services/slideVideo'),
      ])
      // The slides as "Save as PDF" prints them — hidden ones are already out,
      // so the notes are taken from the slides shown, in the same order.
      const pdf = await officeJobToPdf(await view.pdfJob())
      const notes = (await pptxText(office.bytes)).filter(s => !s.hidden).map(s => s.notes)
      const korean = notes.some(n => /[가-힣]/.test(n))
      const video = await buildSlideVideo({
        pdf,
        notes,
        synthesize: tts.synthesizeBatch,
        language: korean ? 'kor' : 'eng',
        captionName: t(korean ? 'video.trackKorean' : 'video.trackEnglish'),
        signal: controller.signal,
        onProgress: p => setVideoProgress({ phase: 'making', ...p }),
      })
      setVideoProgress(p => (p ? { ...p, phase: 'saving' } : p))
      const name = await api.writeVideoFile(target.token, video.mp4)
      showToast(t('video.saved', { name }))
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') showToast(t('video.cancelled'))
      else {
        console.error('Slide video failed:', err)
        showToast(t('video.failed', { error: errorMessage(err) }))
      }
    } finally {
      videoAbort.current = null
      setVideoProgress(null)
      release?.()
    }
  }, [office, file, tts, stopTts, showToast, reportSpeechFailure])

  const handleSaveOfficePdf = useCallback(async (): Promise<boolean> => {
    const view = officeHandleRef.current
    if (!view || officeSaveBusy.current) return false
    officeSaveBusy.current = true
    try {
      return await saveOfficePdf(view)
    } finally {
      officeSaveBusy.current = false
    }
  }, [saveOfficePdf])

  const handleOfficeFitWidth = useCallback(() => {
    const z = officeHandleRef.current?.fitWidth()
    if (z) setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, +z.toFixed(2))))
  }, [])

  // Memoised. This object used to be rebuilt on every App render, which rebuilt
  // every page's highlight arrays and re-ran the text layer's scroll-to-match —
  // including on the render each scroll step causes through setCurrentPage.
  const viewerSearch = useMemo(
    () => (showSearch ? { matches: search.matches, activeIndex: search.activeIndex } : undefined),
    [showSearch, search.matches, search.activeIndex],
  )

  // ── Global keyboard shortcuts ─────────────────────────────────────────────
  // Declared here, not with the other hooks above, because it needs the
  // read-aloud toggle — and hoisting that instead would put the whole speech
  // wiring above the state it reads.
  // Undo / redo, from the keyboard or the editing toolbar. Page documents only:
  // a Markdown edit happens in a textarea, which has its own undo.
  const canEditHistory = !!pdfDoc && !flowDoc
  const handleUndo = useCallback(() => {
    if (history.undo()) showToast(t('history.undone'))
  }, [history, showToast])
  const handleRedo = useCallback(() => {
    if (history.redo()) showToast(t('history.redone'))
  }, [history, showToast])

  // Closing the window (or reloading) with unsaved changes. In a browser this
  // raises its own "leave site?" prompt; in the desktop app the main process
  // turns it into a dialog (see will-prevent-unload in electron/main.ts).
  const anyUnsaved = unsaved || tabs.some(t => t.snap?.unsaved)
  useEffect(() => {
    if (!anyUnsaved) return
    const hold = (e: BeforeUnloadEvent) => {
      if (leavingRef.current) return
      e.preventDefault(); e.returnValue = ''
    }
    window.addEventListener('beforeunload', hold)
    return () => window.removeEventListener('beforeunload', hold)
  }, [anyUnsaved])

  // Ctrl+S: the document's own save — the source while editing Markdown, a
  // PDF otherwise (what the save button does), for every format.
  const handleSaveShortcut = (() => {
    // An embedded or private viewer saves nothing (Office documents used to
    // slip through here in embed mode, with the save button hidden).
    if (chromeless) return undefined
    if (markdown !== null && appMode === 'editor') return () => { void markdownSaveRef.current?.() }
    if (office !== null) return () => { void handleSaveOfficePdf() }
    // The edited picture in view, or the first that is not saved yet.
    if (unsavedPictures?.length) return () => { void handleSaveOriginal(unsavedPictures.includes(currentPage) ? currentPage : unsavedPictures[0]) }
    return pdfDoc || markdown !== null || email ? () => { void handleExportPdf() } : undefined
  })()

  // ── Copy / paste a stamp ──────────────────────────────────────────────────
  // For putting the same stamp in the same place on every page: copy it on
  // page 1, paste on page 2, and it lands at the same coordinates, size and
  // angle. The page pasted onto is the one under the pointer (the page counter
  // is only tracked in single view), else the page in view. Pasted back onto
  // its own page it is nudged, or the copy would sit exactly on the original.
  // The clipboard outlives the document, so a stamp can be carried to another
  // file too.
  const annotationClipboard = useRef<{ annotation: OmitId<Annotation>; pastesByPage: Map<number, number>; sourceDoc: unknown } | null>(null)

  // Pages picked in the left page list, and when. Ctrl+V pastes onto them —
  // several at once if several are picked — as long as that pick is the latest
  // thing the reader did; clicking in or scrolling the document afterwards
  // means "here" again. The list's selection does not follow scrolling, so
  // without the "latest" rule a pick made long ago would silently win.
  const panelPick = useRef<{ pages: number[]; at: number } | null>(null)
  const documentTouchedAt = useRef(0)
  useEffect(() => { panelPick.current = null }, [pdfDoc])
  useEffect(() => {
    const main = mainRef.current
    if (!main) return
    const touched = () => { documentTouchedAt.current = performance.now() }
    const SCROLL_KEYS = new Set(['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End', ' '])
    const key = (e: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(e.key)) return
      const t = e.target as Element | null
      if (t?.closest('nav, input, textarea, [contenteditable="true"]')) return
      touched()
    }
    main.addEventListener('pointerdown', touched, { passive: true })
    main.addEventListener('wheel', touched, { passive: true })
    window.addEventListener('keydown', key, true)
    return () => {
      main.removeEventListener('pointerdown', touched)
      main.removeEventListener('wheel', touched)
      window.removeEventListener('keydown', key, true)
    }
  }, [])
  const handlePanelSelection = useCallback((pages: number[]) => {
    panelPick.current = pages.length > 0 ? { pages, at: performance.now() } : null
  }, [])
  // Where the pointer is, not which page it was last over: scrolling with the
  // wheel or the keyboard moves the pages under a still pointer and fires no
  // pointer event, so remembering "the page under the last move" pasted every
  // copy after the first onto the page before. The page is looked up at paste
  // time, from the pointer's position, against the pages as they are now.
  const pointerAt = useRef<{ x: number; y: number } | null>(null)
  useEffect(() => {
    const track = (e: PointerEvent) => { pointerAt.current = { x: e.clientX, y: e.clientY } }
    window.addEventListener('pointermove', track, { passive: true })
    return () => window.removeEventListener('pointermove', track)
  }, [])
  const pageUnderPointer = useCallback((): number | null => {
    const at = pointerAt.current
    if (!at) return null
    const el = document.elementFromPoint(at.x, at.y)?.closest(`[${PAGE_ATTR}]`)
    const n = el ? Number(el.getAttribute(PAGE_ATTR)) : NaN
    return Number.isFinite(n) && n > 0 ? n : null
  }, [])
  /** The page with the most of itself on screen — when the pointer is not on one. */
  const pageMostInView = useCallback((): number | null => {
    const view = mainRef.current?.getBoundingClientRect()
    if (!view) return null
    let best: number | null = null
    let bestArea = 0
    for (const el of document.querySelectorAll(`[${PAGE_ATTR}]`)) {
      const r = el.getBoundingClientRect()
      const w = Math.min(r.right, view.right) - Math.max(r.left, view.left)
      const h = Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top)
      if (w > 0 && h > 0 && w * h > bestArea) { bestArea = w * h; best = Number(el.getAttribute(PAGE_ATTR)) }
    }
    return best
  }, [])

  const copySelectedAnnotation = useCallback((): OmitId<Annotation> | null => {
    if (appMode !== 'editor' || !selectedId) return null
    // Text selected in the document means the reader is copying text.
    if (window.getSelection()?.toString()) return null
    const a = annotations.find(x => x.id === selectedId)
    if (!a || !COPYABLE_ANNOTATIONS.has(a.type)) return null
    const { id: _id, ...rest } = a
    void _id
    annotationClipboard.current = { annotation: rest as OmitId<Annotation>, pastesByPage: new Map(), sourceDoc: pdfDoc }
    return rest as OmitId<Annotation>
  }, [appMode, selectedId, annotations, pdfDoc])

  const handleCopyAnnotation = useCallback((): boolean => {
    if (!copySelectedAnnotation()) return false
    showToast(t('annotation.copied'))
    return true
  }, [copySelectedAnnotation, showToast])

  const handleCutAnnotation = useCallback((): boolean => {
    if (!copySelectedAnnotation() || !selectedId) return false
    removeAnnotation(selectedId)
    showToast(t('annotation.cut'))
    return true
  }, [copySelectedAnnotation, selectedId, removeAnnotation, showToast])

  const handlePasteAnnotation = useCallback((): boolean => {
    const clip = annotationClipboard.current
    if (!clip || appMode !== 'editor' || !pdfDoc || numPages < 1) return false
    const source = clip.annotation
    const pick = panelPick.current
    const fromList = isPanelOpen && pick !== null && pick.at > documentTouchedAt.current
    let pages = fromList
      ? pick.pages.filter(p => p >= 1 && p <= numPages)
      : [Math.min(Math.max(1, pageUnderPointer() ?? pageMostInView() ?? currentPage), numPages)]
    // Several pages at once: the page it was copied from already has it.
    if (pages.length > 1 && clip.sourceDoc === pdfDoc) {
      const others = pages.filter(p => p !== source.page)
      if (others.length > 0) pages = others
    }
    if (pages.length === 0) return false
    // One undo step for the whole paste, however many pages it covered.
    recordEdit()
    for (const page of pages) {
      // Same place on another page; nudged on its own page so it is visible.
      const count = clip.pastesByPage.get(page) ?? (page === source.page && clip.sourceDoc === pdfDoc ? 1 : 0)
      clip.pastesByPage.set(page, count + 1)
      const offset = count * PASTE_NUDGE
      addAnnotationRaw({ ...source, page, x: source.x + offset, y: source.y + offset } as OmitId<Annotation>)
    }
    if (pages.length > 1) showToast(t('annotation.pastedPages', { n: pages.length }))
    return true
  }, [appMode, pdfDoc, numPages, currentPage, isPanelOpen, recordEdit, addAnnotationRaw, showToast, pageUnderPointer, pageMostInView])

  useGlobalShortcuts({
    pdfDoc, flowDoc, viewMode, appMode, activeMode, annotations, selectedId,
    // Shift+F5 starts where the reader is — for Word and PowerPoint that is the
    // view's own page, not the PDF counter (which stayed at 1 for them).
    currentPage: pagedOffice ? officePages!.current : currentPage,
    setViewMode, setShowSearch, onEnterFullscreen: enterFullscreen, fileInputRef,
    removeAnnotation, clearMarkups, setActiveMode, selectAnnotation,
    onRunOcr: () => ocr.runPage(currentPage),
    onRunOcrAll: ocr.runAll,
    onToggleSpeech: window.electronAPI?.ttsSynthesize ? handleToggleSpeech : undefined,
    // Bound only while something is being read, so Alt+arrow keeps whatever it
    // otherwise means the rest of the time.
    onSpeechPrevious: tts.status === 'idle' ? undefined : tts.previous,
    onSpeechNext: tts.status === 'idle' ? undefined : tts.next,
    onSpeechPlayPause: tts.status === 'idle' ? undefined
      : () => { void (tts.status === 'paused' ? tts.resume() : tts.pause()) },
    onSpeechPause: tts.status === 'speaking' ? () => { void tts.pause() } : undefined,
    onUndo: canEditHistory ? handleUndo : undefined,
    onRedo: canEditHistory ? handleRedo : undefined,
    onSave: handleSaveShortcut,
    canPrint,
    readOnly: locked,
    onCopyAnnotation: handleCopyAnnotation,
    onCutAnnotation: handleCutAnnotation,
    onPasteAnnotation: handlePasteAnnotation,
  })

  const officeViewProps = {
    zoom,
    fullscreen: viewMode === 'fullscreen',
    onExitFullscreen: handleFullscreenExit,
    viewMode,
    onViewModeChange: handleViewModeChange,
    panelOpen: isPanelOpen,
    handleRef: officeHandleRef,
    onPageInfo: setOfficePages,
    showNotes: showSlideNotes,
    fullscreenStartPage,
    speaking: tts.status !== 'idle' ? tts.currentText : null,
  }

  const actionBarProps = {
    hasPdf: !!pdfDoc,
    flowDoc,
    // Pages take stamps and page edits, Markdown its source. Word, sheets and
    // mail have nothing to edit.
    canEdit: !!pdfDoc || markdown !== null,
    embed: chromeless,
    appMode,
    viewMode,
    zoom,
    rotation,
    activeMode,
    selectedId,
    isExporting: isExporting || savingOfficePdf || videoProgress !== null,
    // A Word or PowerPoint document reports its own pages for the counter.
    numPages: pagedOffice ? officePages!.count : numPages,
    currentPage: pagedOffice ? officePages!.current : currentPage,
    pagedFlow: pagedOffice,
    slideNotes: officePages?.hasNotes
      ? { on: showSlideNotes, onToggle: () => setShowSlideNotes(v => !v) }
      : undefined,
    onSaveSlideVideo: canMakeVideo ? () => { void handleSaveSlideVideo() } : undefined,
    isPanelOpen,
    onTogglePanel: () => setIsPanelOpen(v => !v),
    onUpload: handleUpload,
    onUploadMany: handleUploadMany,
    onOpenUrl: () => setShowUrlModal(true),
    // The same save menu for every format: a PDF (the main button), the file
    // itself, and a viewer exe — Word, PowerPoint and sheets print through
    // their view, Markdown saves its editor text through its own save.
    onExportPdf: office !== null ? () => { void handleSaveOfficePdf() } : () => { void handleExportPdf() },
    onSaveOriginal: markdown !== null ? () => { void markdownSaveRef.current?.() } : () => { void handleSaveOriginal() },
    originalExt: file ? `.${openableExt(documentFileName(file.name, kind, fileBytes ?? new Uint8Array()))}` : undefined,
    pdfIsOriginal: kind === 'pdf',
    onPassword: handlePassword,
    saveLocked: !!savePassword,
    // Booklet, HTML viewer and page images: page documents only.
    onExportSpreads: pdfDoc ? handleExportSpreads : undefined,
    onExportHtml: pdfDoc ? handleExportHtml : undefined,
    onExportImages: pdfDoc ? handleExportImages : undefined,
    // EXE Viewer, every format:
    //   - Electron: appends the document onto a copy of the portable exe.
    //   - Web:      redirects to the installer download (see useExporters).
    onExportExe: handleExportExe,
    // Undefined on the web build, where there is no speech engine — which is
    // also what hides the button.
    onToggleSpeech: window.electronAPI?.ttsSynthesize ? handleToggleSpeech : undefined,
    isSpeaking: tts.status !== 'idle',
    fileName: file ? displayName : undefined,
    tabs: tabs.map(tab => ({
      id: tab.id,
      label: tab.snap ? tab.snap.file.name : (displayName || file?.name || ''),
      unsaved: tab.snap ? tab.snap.unsaved : unsaved,
      active: tab.id === activeTabId,
    })),
    onTab: switchTab,
    onCloseTab: closeTab,
    unsaved,
    onUndo: canEditHistory ? handleUndo : undefined,
    onRedo: canEditHistory ? handleRedo : undefined,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    onPrint: canPrint ? handlePrintAny : undefined,
    onFind: () => setShowSearch(true),
    onCompare: handleCompare,
    redact: redactActions,
    onOptimize: kind === 'pdf' && !chromeless && fileBytes ? () => setOptimizing(false) : undefined,
    picture: images ? {
      onInfo: () => openPictureTool('info', pageMostInView() ?? currentPage),
      ...(chromeless ? {} : {
        onResize: () => openPictureTool('resize', pageMostInView() ?? currentPage),
        onCrop: () => openPictureTool('crop', pageMostInView() ?? currentPage),
      }),
    } : undefined,
    signatureBadge: signatures.length > 0 ? <SignatureBadge list={signatures} onOpen={() => setShowSignatures(v => !v)} /> : undefined,
    onSign: pdfDoc && !chromeless && !bytesUnavailable ? () => setSignDialog({ busy: false, error: null }) : undefined,
    appearance,
    onAppearanceChange: setAppearance,
    onAppModeChange: handleAppModeChange,
    onViewModeChange: handleViewModeChange,
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onZoomReset: handleZoomReset,
    onZoomSet: handleZoomSet,
    onFitWidth: office !== null ? handleOfficeFitWidth : fitWidth,
    onRotate: handleRotate,
    onRotateLeft: handleRotateLeft,
    onModeChange: setActiveMode,
    onStampSelect: (src: string, presetId?: string) => { void handleStampSelect(src, presetId) },
    savedStamps: stampLibrary.stamps,
    onSavedStampSelect: handleSavedStampSelect,
    onSavedStampRemove: (id: string) => { void removeSavedStamp(id) },
    onStampUpload: (f: File) => { void handleStampUpload(f) },
    onSignatureClick: handleSignatureClick,
    onWatermarkClick: handleWatermarkClick,
    fillTool,
    onFillTool: handleFillTool,
    onDeleteSelected: handleDeleteSelected,
    onResetMarkups: handleResetMarkups,
    hasMarkups: annotations.some(isVolatile),
    onRunOcr: () => ocr.runPage(currentPage),
    onRunOcrAll: ocr.runAll,
    onCancelOcr: ocr.cancel,
    isOcrRunning: ocr.isOcrRunning,
    ocrProgress: ocr.ocrProgress,
  }

  const panelVisible = isPanelOpen && !!pdfDoc && viewMode !== 'fullscreen'

  return (
    <div className="flex flex-col h-dvh overflow-hidden bg-gray-900">
      {/* Before the toolbar, purely for the keyboard: the bar is `fixed`, so
          where it sits in the markup does not move it on screen, but it is what
          decides where Tab reaches it. At the end of the tree its first control
          was the 21st stop, behind every toolbar button — and it only exists
          while something is being read, which is exactly when it is the control
          most likely to be wanted. */}
      <TtsBar
        status={tts.status}
        index={tts.index}
        chunkCount={tts.chunkCount}
        progress={speechProgress}
        error={tts.error}
        model={tts.model}
        downloading={tts.downloading}
        downloadProgress={tts.downloadProgress}
        promptOpen={ttsPromptOpen}
        voice={tts.draftVoice}
        speed={tts.draftSpeed}
        canApply={tts.canApply}
        applying={tts.applying}
        onDownload={handleTtsDownload}
        onCancelDownload={tts.cancelDownload}
        onDismissPrompt={() => setTtsPromptOpen(false)}
        onPrevious={tts.previous}
        onNext={tts.next}
        onPause={tts.pause}
        onResume={tts.resume}
        onStop={stopTts}
        onVoiceChange={tts.setVoice}
        onSpeedChange={tts.setSpeed}
        onApply={tts.applySettings}
      />

      {askEncryptPassword && (
        <PasswordSetPrompt
          onSubmit={password => {
            setAskEncryptPassword(false)
            setChosenPassword({ from: documentPassword, value: password })
            showToast(t('password.willApply'))
          }}
          onCancel={() => setAskEncryptPassword(false)}
        />
      )}

      {recoveryItems.length > 0 && (
        <RecoveryDialog
          items={recoveryItems}
          onRecover={key => { setRecoveryItems([]); void recoverDocument(key) }}
          onDiscardAll={() => { setRecoveryItems([]); void window.electronAPI?.recoveryDiscard?.().catch(() => {}) }}
          onLater={() => setRecoveryItems([])}
        />
      )}

      {pendingLeave && file && (
        <UnsavedChangesDialog
          fileName={file.name}
          reason={pendingLeave.reason}
          onSave={async () => {
            const saved = flowDoc && markdown !== null
              ? await (markdownSaveRef.current?.() ?? Promise.resolve(false))
              : unsavedPictures?.length === 1 ? await handleSaveOriginal(unsavedPictures[0]) : await handleExportPdf()
            if (saved) { setPendingLeave(null); pendingLeave.proceed() }
            return saved
          }}
          onDiscard={() => { setPendingLeave(null); pendingLeave.proceed() }}
          onCancel={() => setPendingLeave(null)}
        />
      )}
      {passwordPrompt && (
        <PasswordPrompt
          wrong={passwordPrompt.wrong}
          onSubmit={submitPassword}
          onCancel={cancelPassword}
        />
      )}

      {/* The highlight is for people who can see it; this is the same
          information for people who cannot. Mounted always, because the thing
          most worth announcing — that reading has ended — happens at the moment
          the bar itself disappears. */}


      <SpeechAnnouncer status={tts.status} />

      <SpeechHighlight text={tts.currentText} index={tts.index} scope={speechScope} />



      {/* Hidden file input for F2 / double-click to open — absent while
          private mode is (or may be) on, so F2 has nothing to open. */}
      {!locked && <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={DOCUMENT_ACCEPT}
        className="hidden"
        onChange={e => {
          handleUploadMany(Array.from(e.target.files ?? []))
          e.target.value = ''
        }}
      />}

      <ActionBar {...actionBarProps}>
      <div className="flex flex-1 min-h-0 overflow-hidden relative">
        {/* Mobile backdrop — taps close the drawer; hidden on md+ where panel is inline. */}
        {panelVisible && (
          <div
            className="md:hidden absolute inset-0 bg-black/50 z-20 no-print"
            onClick={() => setIsPanelOpen(false)}
            aria-hidden="true"
          />
        )}

        {/* PagePanel: inline on md+, slide-over drawer on mobile.
            Hidden during print so only the PDF snapshots are sent to paper. */}
        {panelVisible && (
          <div className="absolute md:static inset-y-0 left-0 z-30 md:z-auto shadow-2xl md:shadow-none no-print">
            <PagePanel
              pdfDoc={pdfDoc}
              numPages={numPages}
              currentPage={currentPage}
              isOperating={isPageOperating}
              readOnly={appMode === 'viewer' || !pagesEditable}
              readOnlyNote={appMode === 'editor' && !pagesEditable ? t('panel.pdfOnly') : undefined}
              onError={showToast}
              onClose={() => setIsPanelOpen(false)}
              // A PDF's pages are copied out with pdf-lib; any other page
              // document's are drawn into a new PDF, as "save as PDF" does.
              onSavePages={!chromeless ? handleSavePages : undefined}
              onInsertImages={kind === 'image' && pdfDoc?.images ? (after, files) => { void handleInsertImages(after, files) } : undefined}
              onSelectionChange={handlePanelSelection}
              pictureActions={images ? pictureLabels.map((label, i) => ({ label, run: (page: number) => pictureItems(page)[i].run() })) : undefined}
              outline={outline}
              // Comments live on pages, so only page documents; in a document
              // without any, the tab appears once editing is on.
              comments={comments.length > 0 || commentActions.canEdit ? (
                <CommentsPanel
                  comments={comments}
                  selectedId={selectedId}
                  canEdit={commentActions.canEdit}
                  author={commentAuthor}
                  onAuthorChange={setCommentAuthor}
                  onGo={goToComment}
                  onUpdate={updateAnnotation}
                  onRemove={removeAnnotation}
                />
              ) : undefined}
              commentCount={comments.length}
              onScrollToPage={page => {
                setScrollToPage(page)
                if (viewMode === 'grid') setViewMode('single')
                // On mobile, navigating to a page should close the drawer so
                // the user can see the page they just chose.
                if (window.matchMedia('(max-width: 767px)').matches) {
                  setIsPanelOpen(false)
                }
              }}
              onDeletePages={async pages => {
                if (await handleDeletePages(pages)) showToast(t('panel.deleted', { n: pages.length }))
              }}
              onInsertBlankPage={handleInsertBlankPage}
              onInsertFromPdf={handleInsertFromPdf}
              onReorderPages={handleReorderPages}
            />
          </div>
        )}
        <main
          ref={mainRef}
          aria-label={t('a11y.document')}
          className="flex-1 overflow-hidden bg-[var(--wz-canvas)]"
          onDragOver={e => e.preventDefault()}
          onDrop={e => {
            e.preventDefault()
            handleUploadMany(Array.from(e.dataTransfer.files))
          }}
          onDoubleClick={handleMainDoubleClick}
          // No "Save image as…" on a page in a private viewer.
          onContextMenu={e => {
            if (locked) { e.preventDefault(); return }
            // A picture has a menu of its own; not over the slideshow, where
            // the menu would lie behind the fullscreen page.
            if (!images || viewMode === 'fullscreen') return
            const on = (e.target as Element).closest?.(`[${PAGE_ATTR}]`)
            if (!on) return
            e.preventDefault()
            setPictureMenu({ x: e.clientX, y: e.clientY, page: Number(on.getAttribute(PAGE_ATTR)) })
          }}
        >
          {/* The document's own heading. There was none anywhere in the viewing
              path, so a screen reader had nothing to navigate by and no name for
              what it had just opened — the file name is only painted in the
              toolbar. Hidden, because the toolbar already shows it. */}
          {file && numPages > 0 && (
            <h1 className="sr-only">
              {t('a11y.documentNamed', { name: file.name, n: numPages })}
            </h1>
          )}
          {error && (
            <div className="flex items-center justify-center h-full text-red-600 p-4">
              {t('error.loadFailed', { error })}
            </div>
          )}
          {isLoading && (
            <LoadingIndicator label={t('doc.loading')} />
          )}
          {/* Drag/Open prompt — hidden in embed mode (can't drop into an iframe;
              the PDF auto-loads from ?url). */}
          {nothingOpen && openingAtLaunch && (
            <LoadingIndicator label={t('doc.loading')} />
          )}
          {nothingOpen && !openingAtLaunch && (
            <StartScreen onOpenFile={() => fileInputRef.current?.click()} onOpenRecent={openPath} update={update} />
          )}
          {/* Embed and private placeholder: why nothing could be shown, or a
              spinner while it loads. `!file`, not `!pdfDoc`: Word, slides,
              Markdown and mail have no pdfDoc, and the spinner stayed on top
              of them in embed mode. */}
          {chromeless && !file && !isLoading && !error && (
            (locked ? privateMessage : urlError) ? (
              <div className="flex h-full items-center justify-center px-6 text-center text-sm text-red-600 select-none">
                {locked ? privateMessage : urlError}
              </div>
            ) : (
              <LoadingIndicator label={t('url.loading')} />
            )
          )}
          {markdown !== null && (
            <ErrorBoundary>
              <Suspense fallback={null}>
                <MarkdownView
                  source={markdown}
                  filename={file?.name ?? 'document.md'}
                  appMode={appMode}
                  zoom={zoom}
                  fullscreen={viewMode === 'fullscreen'}
                  onExitFullscreen={handleFullscreenExit}
                  onSaved={showToast}
                  onError={showToast}
                  onDirtyChange={setMarkdownDirty}
                  saveRef={markdownSaveRef}
                  textRef={markdownTextRef}
                  recoveredText={recoveredMarkdown && recoveredMarkdown.file === file ? recoveredMarkdown.text : undefined}
                />
              </Suspense>
            </ErrorBoundary>
          )}
          {office && (
            <ErrorBoundary>
              {/* The view's code (up to ~1 MB for slides) is fetched on first
                  use: show the loader meanwhile, not an empty page. */}
              <Suspense fallback={<LoadingIndicator label={t('url.loading')} />}>
                {office.kind === 'docx' ? (
                  <DocxView
                    bytes={office.bytes}
                    {...officeViewProps}
                  />
                ) : office.kind === 'pptx' ? (
                  <PptxView
                    bytes={office.bytes}
                    {...officeViewProps}
                  />
                ) : (
                  <SheetView
                    bytes={office.bytes}
                    name={office.name}
                    {...officeViewProps}
                  />
                )}
              </Suspense>
            </ErrorBoundary>
          )}
          {email && (
            <ErrorBoundary>
              <Suspense fallback={null}>
                <EmailView
                  email={email}
                  onOpenAttachment={locked ? undefined : handleUpload}
                  canDownload={!locked}
                  zoom={zoom}
                  fullscreen={viewMode === 'fullscreen'}
                  onExitFullscreen={handleFullscreenExit}
                />
              </Suspense>
            </ErrorBoundary>
          )}
          {pdfDoc && (
            <ErrorBoundary>
              <Suspense fallback={
                <LoadingIndicator label={t('url.loading')} />
              }>
              <CommentContext.Provider value={commentActions}>
              <FormContext.Provider value={formActions}>
              <FillContext.Provider value={fillActions}>
              <CompareContext.Provider value={compareView}>
              <SignAreaContext.Provider value={onSignArea}>
              <PdfViewer
                pdfDoc={pdfDoc}
                numPages={numPages}
                zoom={zoom}
                rotation={rotation}
                appMode={appMode}
                kind={kind}
                annotations={annotations}
                selectedId={selectedId}
                activeMode={activeMode}
                viewMode={viewMode}
                fullscreenLayout={fullscreenLayout}
                fullscreenStartPage={fullscreenStartPage}
                fullscreenFollowPage={presentFollowPage}
                pendingStamp={pendingStamp}
                pendingSignature={pendingSignature}
                onAnnotationSelect={selectAnnotation}
                onAnnotationUpdate={updateAnnotation}
                onAnnotationAdd={handleAnnotationAdd}
                onGridPageClick={handleGridPageClick}
                onFullscreenExit={handleFullscreenExit}
                onCurrentPageChange={setCurrentPage}
                search={viewerSearch}
                ocrResults={ocr.ocrResults}
                ocrActivePage={ocr.ocrActivePage}
                onOcrRequest={ocr.runPage}
                onRegionCopy={handleRegionCopy}
              />
              </SignAreaContext.Provider>
              </CompareContext.Provider>
              </FillContext.Provider>
              </FormContext.Provider>
              </CommentContext.Provider>
              </Suspense>
            </ErrorBoundary>
          )}
        </main>
        {pictureMenu && images && (
          <PictureMenu at={pictureMenu} label={t('picture.menu')} items={pictureItems(pictureMenu.page)} onClose={closePictureMenu} />
        )}
        {pictureTool && pictureTool.doc === pdfDoc && (
          <Suspense fallback={null}>
            <PictureTools tool={pictureTool.tool} entry={pictureTool.entry}
              onApply={r => { applyPictureEdit(pictureTool.page, r).catch((err: unknown) => showToast(t('picture.failed', { error: errorMessage(err) }))) }}
              onSaved={message => { setPictureTool(null); showToast(message) }}
              onError={err => { setPictureTool(null); showToast(t('picture.failed', { error: errorMessage(err) })) }}
              onClose={() => setPictureTool(null)} />
          </Suspense>
        )}
        {optimizing !== null && fileBytes && (
          <OptimizeDialog size={fileBytes.byteLength} busy={optimizing} onRun={choice => { void runOptimize(choice) }} onCancel={() => setOptimizing(null)} />
        )}
        {signDialog && (
          <SignDialog busy={signDialog.busy} error={signDialog.error}
            onSign={input => { void startSigning(input) }} onCancel={() => { if (!signDialog.busy) setSignDialog(null) }} />
        )}
        {showSignatures && signatures.length > 0 && (
          <SignaturePanel list={signatures} onClose={() => setShowSignatures(false)}
            onGo={page => { setScrollToPage(page); if (viewMode === 'grid') setViewMode('single') }} />
        )}
        {redactDialog === 'apply' && (
          <RedactApplyDialog marks={redactMarks.length} pages={new Set(redactMarks.map(m => m.page)).size} busy={redacting}
            onApply={removeHidden => { void applyRedaction(removeHidden) }} onCancel={() => { if (!redacting) setRedactDialog(null) }} />
        )}
        {redactDialog === 'find' && (
          <RedactFindDialog onSearch={findForRedaction} onMark={markFound} onCancel={() => setRedactDialog(null)} />
        )}
        {shownComparison && (
          <Suspense fallback={null}>
            <ComparePanel result={shownComparison.result} oldName={shownComparison.oldName} active={compareActive}
              onPick={pickChange} onClose={() => setComparison(null)} onSaveReport={() => { void saveCompareReport() }} />
          </Suspense>
        )}
      </div>
      </ActionBar>

      {/* Find bar (Ctrl+F) */}
      {showSearch && (pdfDoc || flowDoc) && (
        <SearchBar
          total={findBar.total}
          activeIndex={findBar.activeIndex}
          isSearching={findBar.isSearching}
          progress={findBar.progress}
          options={findBar.options}
          onOptionsChange={findBar.setOptions}
          results={findBar.results}
          onSelect={findBar.select}
          onChange={findBar.run}
          onNext={findBar.next}
          onPrev={findBar.prev}
          onClose={() => { setShowSearch(false); findBar.clear() }}
        />
      )}

      {/* Lazy-loaded modals — Suspense fallback is `null` because the user
          clicked a button, so a tiny load delay is acceptable. */}
      <ErrorBoundary resetKey={file}>
      <Suspense fallback={null}>
        {showSignaturePad && (
          <SignaturePad onConfirm={handleSignatureConfirm} onCancel={handleSignatureCancel} />
        )}
        {showWatermarkConfig && (
          <WatermarkConfig onConfirm={handleWatermarkConfirm} onCancel={handleWatermarkCancel} />
        )}
        {showUrlModal && (
          <OpenUrlModal
            loading={urlLoading}
            onSubmit={handleOpenUrl}
            onCancel={() => { if (!urlLoading) setShowUrlModal(false) }}
          />
        )}
        {previewPages && (
          <PrintPreviewModal
            pages={previewPages}
            onConfirm={confirmPrint}
            onCancel={cancelPrint}
          />
        )}
      </Suspense>
      </ErrorBoundary>
      {videoProgress && (
        <VideoExportPanel progress={videoProgress} onCancel={() => videoAbort.current?.abort()} />
      )}
      {toast && (
        <Toast
          key={toast.id}
          message={toast.message}
          onDismiss={() => setToast(null)}
        />
      )}

      {update.state?.ready && (
        <UpdateToast version={update.state.ready} onInstall={restartToUpdate} />
      )}

      {/* Print preparation overlay. Rendering ~80 pages with annotations
          composited onto canvases can take a few seconds; without this the
          user just sees the UI frozen until the system print dialog appears. */}
      {isPrinting && (
        <div data-wz-dim="0.7" className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center no-print">
          <div className="text-center text-white">
            <div className="animate-spin h-12 w-12 border-4 border-white/80 border-t-transparent rounded-full mx-auto mb-4" />
            <p className="text-base font-medium">{t('print.preparing')}</p>
            {printProgress.total > 0 && (
              <p className="text-sm text-gray-300 mt-1">
                {t('print.progress', { done: printProgress.done, total: printProgress.total })}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
