import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { OcrTextLayer } from './OcrTextLayer'
import type { OcrWord } from '../../types/ocr'

const words: OcrWord[] = [
  { text: 'alpha', score: 1, x: 10, y: 20, width: 40, height: 12, rotation: 0 },
  { text: 'beta',  score: 1, x: 10, y: 40, width: 30, height: 12, rotation: 0 },
]

describe('OcrTextLayer', () => {
  it('renders one span per word in order, positioned at x*scale', () => {
    const { container } = render(
      <OcrTextLayer words={words} scale={2} width={200} height={200} />,
    )
    const spans = container.querySelectorAll(':scope > div > span')
    expect(spans).toHaveLength(2)
    expect(spans[0].textContent).toBe('alpha')
    expect((spans[0] as HTMLElement).style.left).toBe('20px') // 10 * 2
    expect((spans[0] as HTMLElement).style.top).toBe('40px')  // 20 * 2
  })

  it('applies highlight classes by item index', () => {
    const { container } = render(
      <OcrTextLayer words={words} scale={1} width={200} height={200}
        highlights={[{ itemStart: 1, itemEnd: 1, active: true, index: 0 }]} />,
    )
    const spans = container.querySelectorAll<HTMLElement>(':scope > div > span')
    expect(spans[0].querySelector('.wz-search-hl')).toBeNull()
    expect(spans[1].querySelector('.wz-search-hl-active')).not.toBeNull()
  })

  it('cannot be scrolled by bringing a match into view (overflow clip, not hidden)', () => {
    const { container } = render(<OcrTextLayer words={words} scale={1} width={200} height={200} />)
    expect((container.firstElementChild as HTMLElement).style.overflow).toBe('clip')
  })

  it('renders nothing for an empty word list', () => {
    const { container } = render(<OcrTextLayer words={[]} scale={1} width={10} height={10} />)
    expect(container.querySelectorAll('span')).toHaveLength(0)
  })

  it('is selection-only without onEditCommit (double-click opens no editor)', () => {
    const { container } = render(<OcrTextLayer words={words} scale={1} width={200} height={200} />)
    fireEvent.doubleClick(container.querySelector(':scope > div > span')!)
    expect(container.querySelector('input')).toBeNull()
  })

  it('opens an inline editor in edit mode and commits with the word PDF bounds', () => {
    const onEditCommit = vi.fn()
    const { container } = render(
      <OcrTextLayer words={words} scale={2} width={200} height={200} onEditCommit={onEditCommit} />,
    )
    fireEvent.doubleClick(container.querySelector(':scope > div > span')!)
    const input = container.querySelector('input') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.value).toBe('alpha')               // seeded with the recognized text
    fireEvent.change(input, { target: { value: '알파' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // Commit passes the word's PDF-point bounds straight through (no scaling).
    expect(onEditCommit).toHaveBeenCalledWith(
      expect.objectContaining({ text: '알파', x: 10, y: 20, width: 40, height: 12 }),
    )
    expect(container.querySelector('input')).toBeNull() // editor closes after commit
  })
})

describe('OcrTextLayer bringing the current match into view', () => {
  it('scrolls to it once, and again only for another match', () => {
    const scroll = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scroll
    try {
      const words = ['가', '나', '다'].map((text, i) => ({ text, score: 1, x: 0, y: i * 20, width: 10, height: 10, rotation: 0 as const }))
      const hl = (item: number, index: number) => [{ itemStart: item, itemEnd: item, active: true, index }]
      const layer = (h: ReturnType<typeof hl>, scale = 1) => <OcrTextLayer words={words} scale={scale} width={100} height={100} highlights={h} />
      const { rerender } = render(layer(hl(1, 0)))
      expect(scroll).toHaveBeenCalledTimes(1)
      expect((scroll.mock.contexts[0] as HTMLElement).closest('span')!.textContent).toBe('나')
      rerender(layer(hl(1, 0), 2))                 // a render is not a new match
      expect(scroll).toHaveBeenCalledTimes(1)
      rerender(layer(hl(2, 1)))
      expect(scroll).toHaveBeenCalledTimes(2)
    } finally { Element.prototype.scrollIntoView = original }
  })
})

it('marks only the matched part of a line', () => {
  const line: OcrWord[] = [{ text: '계속 증가', score: 1, x: 0, y: 0, width: 100, height: 20, rotation: 0, charX: [0, 30, 60, 70, 85, 100] }]
  const { container } = render(<OcrTextLayer words={line} scale={2} width={200} height={200}
    highlights={[{ itemStart: 0, itemEnd: 0, startChar: 3, endChar: 5, active: true, index: 0 }]} />)
  const marks = container.querySelectorAll<HTMLElement>('.wz-search-hl')
  expect(marks).toHaveLength(1)
  expect([marks[0].style.left, marks[0].style.width]).toEqual(['70%', '30%'])
  expect(marks[0].className).toContain('wz-search-hl-active')
  expect(container.querySelector('span')!.textContent).toBe('계속 증가')
})
