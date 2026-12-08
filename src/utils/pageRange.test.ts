import { describe, it, expect } from 'vitest'
import { parsePageRange } from './pageRange'

describe('pages typed in the print preview', () => {
  it('reads single pages and runs, in order, without repeats', () => {
    expect(parsePageRange('5, 1-3, 2', 9)).toEqual({ pages: [1, 2, 3, 5] })
  })

  it('accepts the separators Korean users type', () => {
    expect(parsePageRange('2~4', 9)).toEqual({ pages: [2, 3, 4] })
    expect(parsePageRange('1 - 2,4', 9)).toEqual({ pages: [1, 2, 4] })
  })

  it('runs an open range to the last page', () => {
    expect(parsePageRange('7-', 9)).toEqual({ pages: [7, 8, 9] })
  })

  it('says which mistake was made', () => {
    expect(parsePageRange('  ', 5)).toEqual({ error: 'empty' })
    expect(parsePageRange('a', 5)).toEqual({ error: 'syntax' })
    expect(parsePageRange('4-2', 5)).toEqual({ error: 'syntax' })
    expect(parsePageRange('0', 5)).toEqual({ error: 'syntax' })
    // The reported case: page 7 of a five-page document.
    expect(parsePageRange('7', 5)).toEqual({ error: 'outOfRange' })
  })
})
