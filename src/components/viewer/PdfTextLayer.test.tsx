import { describe, it, expect, vi } from 'vitest'
import { render, waitFor, fireEvent } from '@testing-library/react'
import type { ViewerDoc } from '../../types/viewerDoc'

// A stand-in for pdfjs's TextLayer that builds the DOM by pdfjs's own rules
// (pdf.mjs `#processItems` / `#appendText`): a marked-content marker opens a
// wrapper <span> and gets no text element; every item with a `str` gets an
// element in `textDivs`, attached only when the string is non-empty; `hasEOL`
// appends a <br>. Those rules are what made "nth child span" the wrong element.
vi.mock('pdfjs-dist', () => ({
  TextLayer: class {
    textDivs: HTMLElement[] = []
    private items: Array<{ str?: string; hasEOL?: boolean; type?: string }>
    private container: HTMLElement
    constructor({ textContentSource, container }: { textContentSource: { items: never[] }; container: HTMLElement }) {
      this.items = textContentSource.items
      this.container = container
    }
    update = layerUpdate
    async render() {
      let parent = this.container
      for (const item of this.items) {
        if (item.str === undefined) {
          if (item.type?.startsWith('beginMarkedContent')) {
            const wrapper = document.createElement('span')
            wrapper.className = 'markedContent'
            parent.append(wrapper)
            parent = wrapper
          } else if (item.type === 'endMarkedContent') {
            parent = parent.parentElement as HTMLElement
          }
          continue
        }
        const div = document.createElement('span')
        div.textContent = item.str
        this.textDivs.push(div)
        if (item.str !== '') parent.append(div)
        if (item.hasEOL) parent.append(document.createElement('br'))
      }
    }
  },
}))

const layerUpdate = vi.fn()
const { PdfTextLayer } = await import('./PdfTextLayer')

// String items (what search indexes): 0 'Intro', 1 '', 2 'the cat', 3 'sat on', 4 'the mat'
const ITEMS = [
  { type: 'beginMarkedContent', tag: 'H1' },
  { str: 'Intro', hasEOL: true },
  { type: 'endMarkedContent' },
  { str: '', hasEOL: true },
  { type: 'beginMarkedContentProps', tag: 'P' },
  { str: 'the cat', hasEOL: false },
  { str: 'sat on', hasEOL: true },
  { type: 'endMarkedContent' },
  { str: 'the mat', hasEOL: false },
]

const getTextContent = vi.fn(async () => ({ items: ITEMS }))

function doc(): ViewerDoc {
  return {
    getPage: vi.fn(async () => ({
      getTextContent,
      getViewport: () => ({ width: 100, height: 100, scale: 1, rotation: 0 }),
    })),
  } as unknown as ViewerDoc
}

describe('PdfTextLayer search highlights', () => {
  it('highlights the element for the matched text item, not the nth child span', async () => {
    const { container } = render(
      <PdfTextLayer pdfDoc={doc()} pageNumber={1} scale={1} rotation={0} width={100} height={100}
        highlights={[
          { itemStart: 2, itemEnd: 2, active: false, index: 0 },
          { itemStart: 4, itemEnd: 4, active: true, index: 1 },
        ]} />,
    )
    await waitFor(() => expect(container.querySelector('.wz-search-hl-active')).not.toBeNull())
    const hl = [...container.querySelectorAll('.wz-search-hl')].map(e => e.textContent)
    expect(hl).toEqual(['the cat', 'the mat'])
    expect(container.querySelector('.wz-search-hl-active')!.textContent).toBe('the mat')
  })

  it('scrolls the active match into view once, however often highlights re-apply', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    const highlights = [{ itemStart: 4, itemEnd: 4, active: true, index: 3 }]
    const { container, rerender } = render(
      <PdfTextLayer pdfDoc={doc()} pageNumber={1} scale={1} rotation={0} width={100} height={100} highlights={highlights} />,
    )
    await waitFor(() => expect(container.querySelector('.wz-search-hl-active')).not.toBeNull())
    const d = spy.mock.calls.length
    expect(d).toBe(1)
    rerender(<PdfTextLayer pdfDoc={doc()} pageNumber={1} scale={1} rotation={0} width={100} height={100} highlights={[...highlights]} />)
    expect(spy.mock.calls.length).toBe(1)
    spy.mockRestore()
  })

  // scrollIntoView scrolls every scroll container around a match, and an
  // overflow:hidden box is one: on a real report the layer itself scrolled
  // 123 px and every highlight slid off its words. `clip` cannot scroll.
  it('cannot be scrolled by bringing a match into view (overflow clip, not hidden)', () => {
    const { container } = render(
      <PdfTextLayer pdfDoc={doc()} pageNumber={1} scale={1} rotation={0} width={100} height={100} />,
    )
    expect((container.firstElementChild as HTMLElement).style.overflow).toBe('clip')
  })

  it('zooming re-lays out the same spans instead of fetching and rebuilding them', async () => {
    getTextContent.mockClear(); layerUpdate.mockClear()
    const d = doc()
    const { container, rerender } = render(
      <PdfTextLayer pdfDoc={d} pageNumber={1} scale={1} rotation={0} width={100} height={100} />,
    )
    await waitFor(() => expect(container.querySelectorAll('span:not(.markedContent)').length).toBeGreaterThan(0))
    const spans = [...container.querySelectorAll('span')]
    for (const scale of [1.25, 1.5, 2]) {
      rerender(<PdfTextLayer pdfDoc={d} pageNumber={1} scale={scale} rotation={0} width={100 * scale} height={100 * scale} />)
    }
    expect(getTextContent).toHaveBeenCalledTimes(1)
    expect(layerUpdate).toHaveBeenCalledTimes(3)
    expect([...container.querySelectorAll('span')]).toEqual(spans)
  })
})

describe('PdfTextLayer marking the word alone', () => {
  const layer = (d: ViewerDoc, highlights: { itemStart: number; itemEnd: number; startChar: number; endChar: number; active: boolean; index: number }[], onEditCommit?: () => void) => (
    <PdfTextLayer pdfDoc={d} pageNumber={1} scale={1} rotation={0} width={100} height={100} highlights={highlights} onEditCommit={onEditCommit} />
  )
  const cat = { itemStart: 2, itemEnd: 2, startChar: 4, endChar: 7, active: true, index: 0 }

  it('wraps the matched characters and puts the text back afterwards', async () => {
    const d = doc()
    const { container, rerender } = render(layer(d, [cat]))
    await waitFor(() => expect(container.querySelector('.wz-search-hl-active')?.textContent).toBe('cat'))
    const span = container.querySelector('.wz-search-hl-active')!.parentElement!
    expect(span.textContent).toBe('the cat')
    rerender(layer(d, []))
    expect(container.querySelector('.wz-search-hl')).toBeNull()
    expect(span.childNodes).toHaveLength(1)
    expect(span.textContent).toBe('the cat')
  })

  it('edits the whole text item when its marked word is double-clicked', async () => {
    const { container } = render(layer(doc(), [cat], vi.fn()))
    await waitFor(() => expect(container.querySelector('.wz-search-hl-active')).not.toBeNull())
    fireEvent.doubleClick(container.querySelector('.wz-search-hl-active')!)
    await waitFor(() => expect(container.parentElement!.querySelector('input')?.value).toBe('the cat'))
  })
})
