import { describe, it, expect } from 'vitest'
import { editedPages } from './editedPages'

const E = (...ids: string[]) => ids.map(src => ({ src }))
const none = new Set<string>()

describe('editedPages', () => {
  it('lists edited pictures that are not on disk yet', () => {
    expect(editedPages(E('a', 'b'), E('a', 'b'), () => false, none)).toEqual([])
    expect(editedPages(E('a', 'b'), E('a', 'B'), p => p === 2, none)).toEqual([2])
    expect(editedPages(E('a', 'b'), E('A', 'B'), () => true, new Set(['A']))).toEqual([2])
  })

  it('gives up when pages were moved, added or removed', () => {
    expect(editedPages(E('a', 'b'), E('b', 'a'), () => false, none)).toBeNull()
    expect(editedPages(E('a', 'b'), E('B'), () => true, none)).toBeNull()
  })
})
