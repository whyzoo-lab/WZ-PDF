import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useSearch } from './useSearch'

// pdfjs doc whose pages have NO text items (scanned) — forces OCR fallback.
function emptyTextDoc() {
  return {
    getPage: vi.fn(async () => ({ getTextContent: async () => ({ items: [] }) })),
  } as unknown as import('../types/viewerDoc').ViewerDoc
}

describe('useSearch with OCR provider', () => {
  it('searches OCR words when the page has no pdfjs text', async () => {
    const doc = emptyTextDoc()
    const ocrProvider = (page: number) => (page === 1 ? ['hello', 'world'] : undefined)
    const { result } = renderHook(() => useSearch(doc, 1, ocrProvider))

    await act(async () => { await result.current.run('world') })
    expect(result.current.matches).toHaveLength(1)
    expect(result.current.matches[0]).toMatchObject({ page: 1, itemStart: 1, itemEnd: 1 })
  })
})

describe('useSearch in a HWP', () => {
  const run = (text: string, x: number, y: number, width: number, goesOn?: boolean) => ({ text, x, y, width, height: 12, ...(goesOn ? { goesOn } : {}) })
  const hwp = (pages: ReturnType<typeof run>[][]) => ({
    ...emptyTextDoc(), getPageText: vi.fn(async (n: number) => pages[n - 1]),
  }) as unknown as import('../types/viewerDoc').ViewerDoc
  const find = async (doc: import('../types/viewerDoc').ViewerDoc, n: number, q: string, ocr?: (p: number) => string[] | undefined) => {
    const { result } = renderHook(() => useSearch(doc, n, ocr))
    await act(async () => { await result.current.run(q) })
    return result.current.matches.map(m => [m.page, m.itemStart, m.itemEnd])
  }

  it('finds the document text without OCR, counting runs as the page draws them', async () => {
    const doc = hwp([[run('표지', 0, 0, 24)], [run(' ', 0, 0, 6), run('평가종류', 6, 0, 48)]])
    expect(await find(doc, 2, '평가종류')).toEqual([[2, 1, 1]])
  })

  it('finds a word cut by the end of a line', async () => {
    const doc = hwp([[run('계속 증가하', 0, 0, 70), run('는 추세', 0, 20, 40, true)]])
    expect(await find(doc, 1, '증가하는')).toEqual([[1, 0, 1]])
  })

  it('finds a phrase drawn in pieces, and a number in its caption', async () => {
    const doc = hwp([[run('그림 ', 0, 0, 30), run('1', 30, 0, 7), run(' 화면', 37, 0, 40)]])
    expect(await find(doc, 1, '그림 1 화면')).toEqual([[1, 0, 2]])
  })

  it('does not run one paragraph or table cell into the next', async () => {
    const doc = hwp([[run('금액', 0, 0, 24), run('비고', 200, 0, 24), run('합계', 0, 20, 24)]])
    expect(await find(doc, 1, '금액비고')).toEqual([])
    expect(await find(doc, 1, '비고합계')).toEqual([])
  })

  it('uses OCR on a page that is only a picture, and not on one with text', async () => {
    const doc = hwp([[run('본문', 0, 0, 24)], []])
    expect(await find(doc, 2, '스캔', () => ['스캔'])).toEqual([[2, 0, 0]])
  })
})

describe('useSearch when every match is before the page in view', () => {
  const doc = (texts: string[]) => ({
    getPage: vi.fn(async (n: number) => ({ getTextContent: async () => ({ items: [{ str: texts[n - 1] }] }) })),
  }) as unknown as import('../types/viewerDoc').ViewerDoc

  it('makes the first of them the current match', async () => {
    const { result } = renderHook(() => useSearch(doc(['x 표', '표', '없음']), 3, undefined, 3))
    await act(async () => { await result.current.run('표') })
    expect(result.current.matches).toHaveLength(2)
    expect(result.current.activeIndex).toBe(0)
    expect(result.current.active?.page).toBe(1)
  })

  it('still starts at the first match from the page in view on when there is one', async () => {
    const { result } = renderHook(() => useSearch(doc(['표', '표', '표']), 3, undefined, 3))
    await act(async () => { await result.current.run('표') })
    expect(result.current.active?.page).toBe(3)
  })
})

describe('where in its items a match is', () => {
  it('names the first and last character, over a line end too', async () => {
    const doc = {
      getPage: vi.fn(async () => ({ getTextContent: async () => ({ items: [{ str: 'see the red', hasEOL: true }, { str: 'fox run' }] }) })),
    } as unknown as import('../types/viewerDoc').ViewerDoc
    const { result } = renderHook(() => useSearch(doc, 1))
    await act(async () => { await result.current.run('red fox') })
    expect(result.current.matches[0]).toMatchObject({ itemStart: 0, startChar: 8, itemEnd: 1, endChar: 3 })
    await act(async () => { await result.current.run('red') })
    expect(result.current.matches[0]).toMatchObject({ itemStart: 0, startChar: 8, itemEnd: 0, endChar: 11 })
  })
})
