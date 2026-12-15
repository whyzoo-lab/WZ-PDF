/**
 * The window buttons (minimise, maximise, close) are drawn by Windows over
 * the top-right of the page (`titleBarOverlay`), so a dialog's dark backdrop
 * cannot cover them: they stayed bright on top of a dimmed window. Every
 * backdrop that darkens the window carries `data-wz-dim="<opacity>"`, and
 * while one is on screen the buttons are given the same darkening
 * (`appearance:titlebar` → `titleBarColors(dark, dim)` in the main process).
 */

export const DIM_ATTR = 'data-wz-dim'

/** The darkest backdrop on screen, 0 when none is. */
export function currentDim(root: ParentNode = document): number {
  let dim = 0
  for (const el of root.querySelectorAll(`[${DIM_ATTR}]`)) {
    const v = Number(el.getAttribute(DIM_ATTR))
    if (Number.isFinite(v)) dim = Math.max(dim, Math.min(1, Math.max(0, v)))
  }
  return dim
}

export interface TitleBar {
  setDark(dark: boolean): void
  stop(): void
}

/**
 * Keeps the window buttons in step with the theme and with any open dialog.
 * `send` is told only when what it would draw changes.
 */
export function startTitleBar(send: (dark: boolean, dim: number) => void): TitleBar {
  let dark: boolean | null = null
  let dim = currentDim()
  let sent = ''
  const update = () => {
    if (dark === null) return
    const key = `${dark}:${dim}`
    if (key === sent) return
    sent = key
    send(dark, dim)
  }
  // Dialogs mount and unmount, so only added and removed subtrees are looked
  // at — pages, text layers and sheet rows change the DOM all the time, and
  // searching the whole document on each of those would be waste.
  const hasDim = (n: Node) => n instanceof Element && (n.hasAttribute(DIM_ATTR) || !!n.querySelector(`[${DIM_ATTR}]`))
  const observer = typeof MutationObserver === 'function'
    ? new MutationObserver(records => {
      if (!records.some(r => [...r.addedNodes].some(hasDim) || [...r.removedNodes].some(hasDim))) return
      dim = currentDim()
      update()
    })
    : null
  observer?.observe(document.body, { childList: true, subtree: true })
  return {
    setDark(next) { dark = next; dim = currentDim(); update() },
    stop() { observer?.disconnect() },
  }
}
