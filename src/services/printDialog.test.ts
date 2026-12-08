import { describe, it, expect, vi, afterEach } from 'vitest'
import { isLandscape, openPrintDialog, pageOrientationStyle, pageRuns } from './printDialog'

afterEach(() => {
  delete (window as { electronAPI?: unknown }).electronAPI
  vi.restoreAllMocks()
})

describe('the print dialog, opened with the reader\'s choice', () => {
  it('turns 1-based pages into 0-based runs', () => {
    expect(pageRuns([5, 1, 2, 3, 3])).toEqual([{ from: 0, to: 2 }, { from: 4, to: 4 }])
  })

  it('turns the paper the way most pages are', () => {
    const a4 = { width: 595, height: 842 }
    const wide = { width: 842, height: 595 }
    expect(isLandscape([a4, a4, wide])).toBe(false)
    expect(isLandscape([wide, wide, a4])).toBe(true)
  })

  it('hands the desktop app orientation and pages, never window.print', async () => {
    const printPage = vi.fn(async () => ({ success: true }))
    ;(window as { electronAPI?: unknown }).electronAPI = { printPage }
    const windowPrint = vi.spyOn(window, 'print').mockImplementation(() => {})
    await openPrintDialog({ landscape: false, pages: [2, 3, 5] })
    expect(printPage).toHaveBeenCalledWith({ landscape: false, pageRanges: [{ from: 1, to: 2 }, { from: 4, to: 4 }] })
    expect(windowPrint).not.toHaveBeenCalled()
  })

  it('uses the browser\'s dialog on the web', async () => {
    const windowPrint = vi.spyOn(window, 'print').mockImplementation(() => {})
    await openPrintDialog({ landscape: true })
    expect(windowPrint).toHaveBeenCalledTimes(1)
  })

  it('says the orientation in the page\'s own CSS while printing', () => {
    const remove = pageOrientationStyle(false)
    expect(document.head.innerHTML).toContain('@page { size: portrait; }')
    remove()
    expect(document.head.innerHTML).not.toContain('size: portrait')
  })
})
