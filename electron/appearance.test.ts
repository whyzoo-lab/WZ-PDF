import { describe, expect, it } from 'vitest'
import { titleBarColors } from './appearance'

describe('titleBarColors', () => {
  it('is the title bar colour with nothing over the window', () => {
    expect(titleBarColors(false)).toEqual({ color: '#e6e7ea', symbolColor: '#374151' })
    expect(titleBarColors(true, 0)).toEqual({ color: '#2a2c31', symbolColor: '#e5e7eb' })
  })

  // A dialog's backdrop (black at 60 %) covers the page but not the window
  // buttons, which Windows draws: they are darkened by the same amount.
  it('is darkened as a backdrop over the window would darken it', () => {
    expect(titleBarColors(false, 0.6)).toEqual({ color: '#5c5c5e', symbolColor: '#161a20' })
    expect(titleBarColors(true, 0.6).color).toBe('#111214')
  })

  it('ignores an amount that is not one', () => {
    expect(titleBarColors(false, Number.NaN)).toEqual(titleBarColors(false))
    expect(titleBarColors(false, 5).color).toBe('#000000')
  })
})
