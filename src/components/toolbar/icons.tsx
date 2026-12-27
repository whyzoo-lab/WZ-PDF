// Toolbar SVG icon components — pure, presentational, no props.
// Extracted from ActionBar.tsx so the toolbar layout logic stays readable.
//
// ── One system, one set of rules ────────────────────────────────────────────
// Every icon below follows the SAME spec so the bar reads as one family:
//   * viewBox   24×24        (was a mix of 20×20 and 24×24 — different optical
//                             weights at the same rendered size)
//   * stroke    1.8, currentColor, fill="none"
//               (was a mix of 1.5 / 1.7 / 1.8 / 2, and several icons declared
//                fill="currentColor" on <svg> then fill="none" on every child)
//   * caps      round cap + round join everywhere
//   * size      w-4 h-4, set once in ICON_CLS
// Solid fills are used only where a shape is genuinely solid (the select arrow,
// the "more" dots). Keep new icons on this spec — mixing weights is what made
// the old set look noisy.

const ICON_CLS = 'w-4 h-4'

/** Shared wrapper: fixes viewBox, stroke weight and line joins in one place. */
function Icon({ children, className = ICON_CLS }: { children: React.ReactNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

// ── View modes ──────────────────────────────────────────────────────────────
export const IconSingle = () => (
  <Icon><rect x="7" y="3" width="10" height="18" rx="1.5" /></Icon>
)
export const IconSpread = () => (
  <Icon>
    <rect x="2.5" y="4" width="8.5" height="16" rx="1.5" />
    <rect x="13" y="4" width="8.5" height="16" rx="1.5" />
  </Icon>
)
export const IconGrid = () => (
  <Icon>
    <rect x="3" y="3" width="7.5" height="8.5" rx="1.2" />
    <rect x="13.5" y="3" width="7.5" height="8.5" rx="1.2" />
    <rect x="3" y="12.5" width="7.5" height="8.5" rx="1.2" />
    <rect x="13.5" y="12.5" width="7.5" height="8.5" rx="1.2" />
  </Icon>
)
export const IconFullscreen = () => (
  <Icon><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></Icon>
)
const RotateBody = () => (
  <>
    <path d="M20 12a8 8 0 1 1-2.3-5.6" />
    <path d="M20 3v4.5h-4.5" />
  </>
)
export const IconRotate = () => (
  <Icon><RotateBody /></Icon>
)

// ── Zoom ────────────────────────────────────────────────────────────────────
export const IconZoomOut = () => (
  <Icon><circle cx="10.5" cy="10.5" r="6.5" /><path d="M7.5 10.5h6M20 20l-4.4-4.4" /></Icon>
)
export const IconZoomIn = () => (
  <Icon><circle cx="10.5" cy="10.5" r="6.5" /><path d="M10.5 7.5v6M7.5 10.5h6M20 20l-4.4-4.4" /></Icon>
)

// ── Editor tools ────────────────────────────────────────────────────────────
export const IconSelect = () => (
  // Solid on purpose: a cursor arrow reads wrong as an outline.
  <Icon><path d="M5 3l14 9-6.2 1.6L10 20 5 3z" fill="currentColor" stroke="none" /></Icon>
)
export const IconStamp = () => (
  <Icon>
    <path d="M9 10V7a3 3 0 1 1 6 0v3" />
    <path d="M7 10h10l-.7 4H7.7L7 10z" />
    <rect x="5" y="16.5" width="14" height="3.5" rx="1.2" />
  </Icon>
)
export const IconSignature = () => (
  <Icon>
    <path d="M3 16c2.5-5 4.5-9.5 5.6-11.4.6-1.1 2.3-.9 2.3.4 0 2.2-1.4 4.3-1.4 6.4 0 2.4 3.4-1.6 4.8-2.7" />
    <path d="M3 20h18" />
  </Icon>
)
export const IconWatermark = () => (
  // Diagonal repeated strokes over a page — no SVG <text> glyph (the old "W"
  // rendered at the mercy of the system font and looked different everywhere).
  <Icon>
    <rect x="3.5" y="3" width="17" height="18" rx="1.8" />
    <path d="M7 15.5l4-6M11.5 15.5l4-6" opacity="0.9" />
  </Icon>
)
export const IconDelete = () => (
  <Icon>
    <path d="M4 6.5h16" />
    <path d="M9.5 6.5V4.5h5v2" />
    <path d="M6.5 6.5l.9 13a1 1 0 0 0 1 .9h7.2a1 1 0 0 0 1-.9l.9-13" />
    <path d="M10.5 10.5v6M13.5 10.5v6" />
  </Icon>
)
export const IconReset = () => (
  // Eraser — deliberately distinct from the rotate/undo arcs.
  <Icon>
    <path d="M9.5 19.5l-4.6-4.6a1.6 1.6 0 0 1 0-2.3l7.3-7.3a1.6 1.6 0 0 1 2.3 0l4.2 4.2a1.6 1.6 0 0 1 0 2.3L13.5 19.5H9.5z" />
    <path d="M20 19.5h-8" />
    <path d="M7.2 10.6l6.2 6.2" />
  </Icon>
)

// ── File / export ───────────────────────────────────────────────────────────
export const IconLink = () => (
  <Icon>
    <path d="M10 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1" />
    <path d="M14 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1" />
  </Icon>
)
export const IconHtml = () => (
  <Icon><path d="M8 8l-4 4 4 4M16 8l4 4-4 4" /><path d="M13.5 5l-3 14" /></Icon>
)
export const IconImage = () => (
  <Icon>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <circle cx="8.5" cy="9.5" r="1.6" />
    <path d="M3.5 17l5-5 3.5 3.5 3-3 5.5 5" />
  </Icon>
)
export const IconExe = () => (
  // App window + a small gear-free "run" chevron; the old version stacked a
  // filled circle and a white cross, which muddied at 16px.
  <Icon>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <path d="M3 9h18" />
    <path d="M10 12.5l3 2.5-3 2.5" />
  </Icon>
)
export const IconPrint = () => (
  <Icon>
    <path d="M7 9V4h10v5" />
    <path d="M7 17.5H5.5A1.5 1.5 0 0 1 4 16v-5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5a1.5 1.5 0 0 1-1.5 1.5H17" />
    <rect x="7" y="14" width="10" height="6" rx="1" />
  </Icon>
)
/** Recognize text — a document inside a scan frame.
 *
 *  The frame's corners are deliberately square while the printer beside it is
 *  all rounded: at 16px the two used to differ only in their innards, and the
 *  silhouette is what the eye actually sorts by. */
/** Rotate counter-clockwise — the same glyph as IconRotate, mirrored, so the
 *  pair reads as one control with two directions rather than two tools. */
export const IconRotateLeft = () => (
  <Icon className="w-4 h-4 -scale-x-100"><RotateBody /></Icon>
)

export const IconOcr = () => (
  <Icon>
    <path d="M3 7.5V3h4.5M16.5 3H21v4.5M21 16.5V21h-4.5M7.5 21H3v-4.5" />
    <path d="M7.5 5.5h6l4 4v9h-10z" />
    <path d="M13.5 5.5v4h4" />
    <path d="M10 13h5M10 16h5" />
  </Icon>
)

// ── Modes ──────────────────────────────────────────────────────────────
/**
 * Pencil over a line — editing.
 *
 * The body is one closed outline: a flat butt at the bottom left (where the
 * pencil is held) rising at 45° to a rounded cap at the top right. The short
 * cross stroke is the ferrule, and the rule underneath is a separate mark, not
 * part of the pencil — that gap is what stops it reading as an arrow.
 */
export const IconPencil = () => (
  <Icon>
    <path d="M3 20.2v-4.5c0-.7.28-1.36.77-1.85L14.2 3.42a4.35 4.35 0 0 1 6.15 6.15L9.94 19.98c-.49.49-1.15.77-1.85.77H3.55a.55.55 0 0 1-.55-.55z" />
    <path d="M13.6 4 19.75 10.15" />
    <path d="M13.2 20.75h7.6" />
  </Icon>
)

/** Closed padlock — the document has a password on it. */
export const IconLock = () => (
  <Icon>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2.2" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
  </Icon>
)
/** Open padlock — the document has no password. The shackle swings right, so
 *  the two states differ in silhouette, not just in colour. */
export const IconLockOpen = () => (
  <Icon>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2.2" />
    <path d="M8 10.5V7.5a4 4 0 0 1 7.8-1.2" />
  </Icon>
)

/** Hamburger — collapsed left cluster. */
/** Vertical dots — collapsed right (actions) cluster. */
export const IconMore = () => (
  <Icon className="w-5 h-5">
    <circle cx="12" cy="5" r="1.7" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none" />
    <circle cx="12" cy="19" r="1.7" fill="currentColor" stroke="none" />
  </Icon>
)

/** Fit the page width — arrows pushing out to both edges of a page. */
export const IconFitWidth = () => (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-4 h-4">
    <rect x="4" y="3" width="12" height="14" rx="1" />
    <path d="M7 10h6M7 10l2-2M7 10l2 2M13 10l-2-2M13 10l-2 2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/** Read aloud — a speaker with sound waves. */
export const IconSpeak = () => (
  <Icon>
    <path d="M4.5 9.5v5h3l4.5 3.5V6l-4.5 3.5h-3z" />
    <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.2 6.4a8 8 0 0 1 0 11.2" />
  </Icon>
)

/** Stop reading — a filled square, the universal stop. */
/** Same square as IconStop; kept under the name the toolbar imports. */
export const IconStopSpeak = () => <IconStop />

// ── Read-aloud transport ────────────────────────────────────────────────────
/** Play — solid triangle, so it reads as a transport control at a glance. */
export const IconPlay = () => (
  <Icon>
    <path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
  </Icon>
)

/** Pause. */
export const IconPause = () => (
  <Icon>
    <path d="M9 5.5v13M15 5.5v13" strokeWidth="2.4" />
  </Icon>
)

/** Back a sentence — solid triangle against a bar, matching Play's weight. */
export const IconPrevSentence = () => (
  <Icon>
    <path d="M17.5 5.5v13L8 12z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
    <path d="M6.5 5.5v13" strokeWidth="2.2" />
  </Icon>
)

/** Forward a sentence. */
export const IconNextSentence = () => (
  <Icon>
    <path d="M6.5 5.5v13L16 12z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
    <path d="M17.5 5.5v13" strokeWidth="2.2" />
  </Icon>
)

/** Stop — closes the reader, so it is the square, not another pause. */
export const IconStop = () => (
  <Icon>
    <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" fill="currentColor" stroke="none" />
  </Icon>
)

/** Which voice — a head in profile, the usual mark for "speaker" as a person
 *  rather than "speaker" as a loudspeaker (which the read-aloud button uses). */
export const IconVoice = () => (
  <Icon>
    <circle cx="12" cy="8" r="3.4" />
    <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" />
  </Icon>
)

/** How fast — a speedometer, whose needle says "rate" without a word. */
export const IconSpeed = () => (
  <Icon>
    <path d="M4 17a8 8 0 1 1 16 0" />
    <path d="M12 17l4-4.5" strokeLinecap="round" />
  </Icon>
)

// ── History ─────────────────────────────────────────────────────────────────
export const IconUndo = () => (
  <Icon><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></Icon>
)
export const IconRedo = () => (
  <Icon><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" /></Icon>
)

// ── Files ───────────────────────────────────────────────────────────────────
// Open is a folder and save is a disk. The arrows they replaced read as
// "upload" and "download" — a web service's verbs, not a desktop app's.
export const IconFolderOpen = () => (
  <Icon>
    <path d="M3.5 18.5V6a1.5 1.5 0 0 1 1.5-1.5h4l2 2.5h7.5A1.5 1.5 0 0 1 20 8.5V10" />
    <path d="M3.5 18.5 6 11.5a1.5 1.5 0 0 1 1.4-1H21l-2.6 7.1a1.5 1.5 0 0 1-1.4.9z" />
  </Icon>
)
/** A film frame with a play mark: "save as video". */
export const IconVideo = () => (
  <Icon>
    <rect x="3.5" y="5.5" width="17" height="13" rx="1.5" />
    <path d="M10.5 9.5v5l4-2.5z" />
  </Icon>
)
/** A document with a folded corner — the file itself, as it was opened. */
export const IconFile = () => (
  <Icon>
    <path d="M6.5 3.5h7l4 4V19a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5" />
    <path d="M13.5 3.5v4h4" />
  </Icon>
)

export const IconSave = () => (
  <Icon>
    <path d="M5 3.5h11l3.5 3.5v11.5A1.5 1.5 0 0 1 18 20H6a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 6 3.5" />
    <path d="M8 3.5v5h7v-5" />
    <rect x="7.5" y="13" width="9" height="7" rx="0.5" />
  </Icon>
)

// ── Rail ────────────────────────────────────────────────────────────────────
/** A magnifier: find in the document (Ctrl+F). */
export const IconSearch = () => (
  <Icon><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 5 5" /></Icon>
)
/** A page beside lines: the page list. */
export const IconPages = () => (
  <Icon><rect x="3.5" y="4" width="8" height="16" rx="1.2" /><path d="M15 7.5h5.5M15 12h5.5M15 16.5h5.5" /></Icon>
)
/** A slide over lines of script: the speaker notes. */
export const IconNotes = () => (
  <Icon><rect x="3.5" y="3.5" width="17" height="9.5" rx="1.2" /><path d="M5 16.5h14M5 20h9" /></Icon>
)
/** A box with a prompt: the command palette (Ctrl+K). */
export const IconCommand = () => (
  <Icon><rect x="3" y="4.5" width="18" height="15" rx="2.5" /><path d="m7.5 10 2.5 2-2.5 2M12.5 14.5h4" /></Icon>
)
/** A half-filled circle: appearance (theme and reading colours). */
export const IconAppearance = () => (
  <Icon><circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none" /></Icon>
)

// ── Comments ────────────────────────────────────────────────────────────────
export const IconHighlight = () => (
  <Icon>
    <path d="M14.5 4.5l5 5-7.5 7.5h-5v-5z" />
    <path d="M7 17l-2.5 2.5" />
    <path d="M3 21h18" strokeWidth="2.6" opacity="0.55" />
  </Icon>
)
export const IconUnderline = () => (
  <Icon>
    <path d="M7 4v6a5 5 0 0 0 10 0V4" />
    <path d="M5 20h14" />
  </Icon>
)
export const IconStrike = () => (
  <Icon>
    <path d="M16.5 6.5C15.6 5 14 4.3 12 4.3c-2.6 0-4.5 1.3-4.5 3.3 0 1.5 1 2.5 3 3.1" />
    <path d="M4 12h16" />
    <path d="M8 17c.8 1.7 2.4 2.7 4.3 2.7 2.6 0 4.5-1.4 4.5-3.5 0-.9-.3-1.6-.9-2.2" />
  </Icon>
)
export const IconNote = () => (
  <Icon>
    <path d="M4 4h16v11l-5 5H4z" />
    <path d="M15 20v-5h5" />
    <path d="M8 9h8M8 12.5h5" />
  </Icon>
)
export const IconFill = () => (
  <Icon>
    <path d="M4 19h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 16v3z" />
    <path d="M13.5 7.5l3 3" />
    <path d="M14 19h6" />
  </Icon>
)
export const IconCompare = () => (
  <Icon>
    <rect x="3" y="4" width="7" height="16" rx="1.2" />
    <rect x="14" y="4" width="7" height="16" rx="1.2" />
    <path d="M5.5 9h2M5.5 12h2M16.5 9h2M16.5 12h2M16.5 15h2" />
  </Icon>
)
export const IconRedact = () => (
  <Icon>
    <rect x="3" y="9" width="18" height="6" rx="1" fill="currentColor" />
    <path d="M4 5h9M4 19h12" />
  </Icon>
)
export const IconCertificate = () => (
  <Icon>
    <rect x="3" y="4" width="18" height="12" rx="1.5" />
    <path d="M7 8h7M7 11h4" />
    <circle cx="16.5" cy="13.5" r="2.5" />
    <path d="M15 16l-1 4 2.5-1.2L19 20l-1-4" />
  </Icon>
)
export const IconCompress = () => (
  <Icon>
    <path d="M6 3h8l4 4v14H6z" />
    <path d="M12 9v4M10 11l2 2 2-2M9 17h6" />
  </Icon>
)

export function IconCrop() {
  return <Icon><path d="M6 2v14a2 2 0 0 0 2 2h14" /><path d="M2 6h14a2 2 0 0 1 2 2v14" /></Icon>
}

export function IconResize() {
  return <Icon><path d="M14 4h6v6" /><path d="M20 4l-7 7" /><path d="M10 20H4v-6" /><path d="M4 20l7-7" /></Icon>
}

export function IconInfo() {
  return <Icon><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.6v.01" /></Icon>
}
