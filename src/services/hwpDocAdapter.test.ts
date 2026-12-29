// src/services/hwpDocAdapter.test.ts
import { describe, it, expect, vi } from 'vitest'
import { createHwpViewerDoc } from './hwpDocAdapter'

function fakeDoc() {
  return {
    pageCount: () => 2,
    free: vi.fn(),
    // sizes the canvas to 60x80 at scale 1 (so natural = 60x80)
    renderPageToCanvas: vi.fn((_n: number, canvas: HTMLCanvasElement, scale: number) => {
      canvas.width = 60 * scale; canvas.height = 80 * scale
    }),
  }
}

describe('hwpDocAdapter', () => {
  it('reports page count and frees the document', () => {
    const d = fakeDoc(); const v = createHwpViewerDoc(d as never)
    expect(v.numPages).toBe(2)
    v.destroy(); expect(d.free).toHaveBeenCalled()
  })

  it('getViewport returns natural size × scale', async () => {
    const d = fakeDoc(); const page = await createHwpViewerDoc(d as never).getPage(1)
    expect(page.getViewport({ scale: 1 })).toEqual({ width: 60, height: 80, scale: 1 })
    expect(page.getViewport({ scale: 2 })).toEqual({ width: 120, height: 160, scale: 2 })
  })

  it('render paints onto the given canvas at the viewport scale and resolves', async () => {
    const d = fakeDoc(); const page = await createHwpViewerDoc(d as never).getPage(1)
    const canvas = document.createElement('canvas')
    await page.render({ canvas, viewport: { width: 120, height: 160, scale: 2 } }).promise
    expect(canvas.width).toBe(120)   // 60 * 2
    // renderPageToCanvas called with page index 0 (0-based) at scale 2 for the real render
    expect(d.renderPageToCanvas).toHaveBeenLastCalledWith(0, canvas, 2)
  })

  it('getTextContent is empty (OCR provides text for HWP)', async () => {
    const page = await createHwpViewerDoc(fakeDoc() as never).getPage(1)
    expect(await page.getTextContent()).toEqual({ items: [] })
  })
})

// The shapes rhwp 0.9.3 emits, taken from a real HWP with footnotes and captions.
describe('numbers the document generates', () => {
  const run = (text: string, x: number, y: number, w: number, displayText?: string) => ({ text, x, y, w, h: 12, ...(displayText ? { displayText } : {}) })
  const doc = (runs: unknown[], tree: unknown) => ({
    ...fakeDoc(),
    getPageTextLayout: () => JSON.stringify({ runs }),
    getPageLayerTreeWithProfile: vi.fn(() => JSON.stringify(tree)),
  })
  const marker = (text: string, x: number, y: number) => ({ type: 'footnoteMarker', text, bbox: { x, y, width: 10, height: 12 } })
  const textOf = async (d: unknown) => (await createHwpViewerDoc(d as never).getPageText!(1)).map(r => r.text)

  it('reads a caption and a footnote number as shown, not as the blank kept for it', async () => {
    const d = doc([run('그림 ', 306, 448, 30), run(' ', 336, 448, 7, '1'), run(' 화면', 343, 448, 40)], {})
    expect((await textOf(d)).join('')).toBe('그림 1 화면')
  })

  it('puts a footnote mark where it stands in the line', async () => {
    const d = doc(
      [run('첫 줄', 50, 100, 60), run('플라스틱 액체', 50, 120, 80), run('와 같은', 140, 120, 50), run('다음 줄', 50, 140, 60)],
      { root: { children: [{ ops: [marker('1)', 130, 120), marker('2)', 110, 140)] }] } },
    )
    expect(await textOf(d)).toEqual(['첫 줄', '플라스틱 액체', '1)', '와 같은', '다음 줄', '2)'])
  })

  it('puts a mark that opens its line before the line, and keeps one with no line at all', async () => {
    const d = doc([run('앞', 50, 100, 20), run('뒤', 70, 120, 20)], { ops: [marker('문1）', 50, 120), marker('9)', 50, 400)] })
    expect(await textOf(d)).toEqual(['앞', '문1）', '뒤', '9)'])
  })

  it('keeps the text when the marks cannot be read', async () => {
    const d = { ...doc([run('본문', 0, 0, 20)], {}), getPageLayerTreeWithProfile: () => { throw new Error('no') } }
    expect(await textOf(d)).toEqual(['본문'])
  })

  it('asks for the page tree once, without the picture bytes', async () => {
    const d = doc([run('본문', 0, 0, 20)], { type: 'image', bbox: { x: 1, y: 1, width: 5, height: 5 } })
    const v = createHwpViewerDoc(d as never)
    await v.getPageText!(1)
    expect(v.pageHasImages!(1)).toBe(true)
    expect(d.getPageLayerTreeWithProfile.mock.calls).toEqual([[0, 'screen', true, true]])
  })
})

describe('text that goes on over a line end', () => {
  it('is marked, within one paragraph of one cell only', async () => {
    const at = (text: string, y: number, charStart: number, paraIdx: number, cell?: number) =>
      ({ text, x: 0, y, w: 50, h: 12, secIdx: 0, paraIdx, charStart, ...(cell === undefined ? {} : { parentParaIdx: 3, controlIdx: 0, cellIdx: cell, cellParaIdx: 0 }) })
    const runs = [at('증가하', 0, 0, 1), at('는 추세', 20, 3, 1), at('새 문단', 40, 0, 2), at('가나', 60, 0, 0, 1), at('다라', 60, 2, 0, 2)]
    const d = { ...fakeDoc(), getPageTextLayout: () => JSON.stringify({ runs }) }
    const got = await createHwpViewerDoc(d as never).getPageText!(1)
    expect(got.map(r => !!r.goesOn)).toEqual([false, true, false, false, false])
  })
})

it('tells the size of a page that has not been drawn, without drawing it', () => {
  const d = { ...fakeDoc(), getPageInfo: (i: number) => JSON.stringify(i ? { width: 1123, height: 794 } : { width: 794, height: 1123 }) }
  const v = createHwpViewerDoc(d as never)
  expect([v.pageSizeHint!(1), v.pageSizeHint!(2)]).toEqual([{ width: 794, height: 1123 }, { width: 1123, height: 794 }])
  expect(d.renderPageToCanvas).not.toHaveBeenCalled()
})

it('gives where each character stands, for a generated number its own', async () => {
  const runs = [
    { text: '가나', x: 0, y: 0, w: 20, h: 10, charX: [0, 10, 20] },
    { text: ' ', x: 20, y: 0, w: 10, h: 10, charX: [0, 6], displayText: '1)', displayCharX: [0, 6, 10] },
  ]
  const d = { ...fakeDoc(), getPageTextLayout: () => JSON.stringify({ runs }) }
  const got = await createHwpViewerDoc(d as never).getPageText!(1)
  expect(got.map(r => r.charX)).toEqual([[0, 10, 20], [0, 6, 10]])
})
