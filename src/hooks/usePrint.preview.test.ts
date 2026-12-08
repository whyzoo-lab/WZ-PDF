import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../services/printPreview', () => ({
  renderPdfPreview: vi.fn(async () => ['blob:page-1', 'blob:page-2']),
}))

// jsdom loads no images: each preview page is a picture of the size its URL says.
vi.mock('../services/annotationCanvas', () => ({
  drawAnnotations: vi.fn(),
  loadImage: vi.fn(async (src: string) => {
    const img = document.createElement('img')
    const wide = src.includes('wide')
    Object.defineProperty(img, 'naturalWidth', { value: wide ? 842 : 595 })
    Object.defineProperty(img, 'naturalHeight', { value: wide ? 595 : 842 })
    return img
  }),
}))

import { usePrint } from './usePrint'

afterEach(() => vi.restoreAllMocks())

describe('previewThenPrint (Office, Markdown, mail)', () => {
  const setup = () => {
    const onError = vi.fn()
    const hook = renderHook(() => usePrint({ pdfDoc: null, numPages: 0, annotations: [], onError }))
    return { hook, onError }
  }

  it('shows the PDF\'s pages, and confirming prints the job — not the pictures', async () => {
    const { hook } = setup()
    const windowPrint = vi.spyOn(window, 'print').mockImplementation(() => {})
    const print = vi.fn(async () => {})
    await act(() => hook.result.current.previewThenPrint(async () => new Uint8Array([1]), print))
    expect(hook.result.current.previewPages).toEqual(['blob:page-1', 'blob:page-2'])

    await act(() => hook.result.current.confirmPrint())
    expect(print).toHaveBeenCalledTimes(1)
    // Portrait pages: the dialog is told so (it came up landscape before).
    expect(print).toHaveBeenCalledWith({ landscape: false })
    expect(windowPrint).not.toHaveBeenCalled()
    expect(hook.result.current.previewPages).toBeNull()
  })

  it('prints nothing when the preview is cancelled', async () => {
    const { hook } = setup()
    const print = vi.fn(async () => {})
    await act(() => hook.result.current.previewThenPrint(async () => new Uint8Array([1]), print))
    act(() => hook.result.current.cancelPrint())
    expect(hook.result.current.previewPages).toBeNull()
    expect(print).not.toHaveBeenCalled()
  })

  it('reports a PDF that could not be made, and opens no preview', async () => {
    const { hook, onError } = setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await act(() => hook.result.current.previewThenPrint(async () => { throw new Error('boom') }, vi.fn()))
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('boom'))
    expect(hook.result.current.previewPages).toBeNull()
    expect(hook.result.current.isPrinting).toBe(false)
  })
})

describe('choosing pages and the paper direction', () => {
  afterEach(() => { delete (window as { electronAPI?: unknown }).electronAPI })

  it('passes the chosen pages to a job that prints as text', async () => {
    const hook = renderHook(() => usePrint({ pdfDoc: null, numPages: 0, annotations: [], onError: vi.fn() }))
    const print = vi.fn(async () => {})
    await act(() => hook.result.current.previewThenPrint(async () => new Uint8Array([1]), print))
    await act(() => hook.result.current.confirmPrint([2]))
    expect(print).toHaveBeenCalledWith({ landscape: false, pages: [2] })
  })

  it('reports a dialog that failed, but not one that was cancelled', async () => {
    const results = [{ success: false, reason: 'cancelled' }, { success: false, reason: 'failed' }]
    ;(window as { electronAPI?: unknown }).electronAPI = { printPage: vi.fn(async () => results.shift()) }
    const { openPrintDialog } = await import('../services/printDialog')
    await expect(openPrintDialog({ landscape: false })).resolves.toBeUndefined()
    await expect(openPrintDialog({ landscape: false })).rejects.toThrow('failed')
  })
})
