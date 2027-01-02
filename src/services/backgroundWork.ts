// Keeping the app at full speed while it works for the reader.
//
// Chromium drops a window that is minimised or covered to the lowest process
// priority (Idle on Windows). On a busy machine that is no processor time at
// all: a spreadsheet and an HWP opened in a minimised window were not on
// screen after 27 s, having been given 0.1 s of it; held here, 16 s and 5 s.
// People open a large file and go on with something else, so the work is held
// at full speed until it is done (main.ts, 'background-work').
//
// Counted, since a document can open while a video is being made. Given back a
// moment late: the loader goes before the first page is drawn, and one
// loader follows another as the views take over.

export const LINGER_MS = 3000

let jobs = 0
let asked = false
let timer: ReturnType<typeof setTimeout> | undefined

function ask(on: boolean): void {
  asked = on
  void window.electronAPI?.setBackgroundWork?.(on).catch(() => undefined)
}

/** Full speed until the returned function is called. */
export function holdFullSpeed(): () => void {
  jobs++
  clearTimeout(timer)
  if (!asked) ask(true)
  let held = true
  return () => {
    if (!held) return
    held = false
    if (--jobs > 0) return
    timer = setTimeout(() => ask(false), LINGER_MS)
  }
}
