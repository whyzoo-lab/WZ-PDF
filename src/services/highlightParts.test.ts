import { describe, it, expect } from 'vitest'
import { highlightParts, partBox } from './highlightParts'

describe('highlightParts', () => {
  it('cuts a match to its characters, across the items it runs over', () => {
    const parts = highlightParts([{ itemStart: 1, itemEnd: 3, startChar: 4, endChar: 2, active: true, index: 0 }])
    expect([...parts]).toEqual([
      [1, [{ from: 4, to: Infinity, active: true }]],
      [2, [{ from: 0, to: Infinity, active: true }]],
      [3, [{ from: 0, to: 2, active: true }]],
    ])
  })

  it('keeps two matches in one item apart, in order', () => {
    const at = (startChar: number, index: number, active = false) => ({ itemStart: 0, itemEnd: 0, startChar, endChar: startChar + 2, active, index })
    expect(highlightParts([at(0, 0), at(5, 1, true)]).get(0)).toEqual([
      { from: 0, to: 2, active: false }, { from: 5, to: 7, active: true },
    ])
  })
})

describe('partBox', () => {
  it('uses the character positions the document gives', () => {
    expect(partBox('계속 증가', 1, 3, { width: 100, height: 20, charX: [0, 30, 60, 70, 85, 100] })).toEqual({ left: 0.3, width: 0.4 })
  })

  it('counts characters, not UTF-16 units', () => {
    expect(partBox('😀가', 2, 3, { width: 40, height: 20, charX: [0, 10, 40] })).toEqual({ left: 0.25, width: 0.75 })
  })

  it('estimates without positions: Hangul twice as wide as a letter', () => {
    expect(partBox('ab가', 2, 3, { width: 100, height: 20 })).toEqual({ left: 0.5, width: 0.5 })
  })

  it('takes the whole box of text set downwards', () => {
    expect(partBox('세로글', 0, 1, { width: 20, height: 60 })).toEqual({ left: 0, width: 1 })
  })

  it('reaches the end of the box for the last character', () => {
    expect(partBox('가나', 1, Infinity, { width: 40, height: 20, charX: [0, 20, 40] })).toEqual({ left: 0.5, width: 0.5 })
  })
})
