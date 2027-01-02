import { describe, expect, it, vi } from 'vitest'
import { CP949_TABLE_BYTES, decodeText } from './text'

const reference = (b: Uint8Array) => new TextDecoder('euc-kr').decode(b)

/** Every two-byte character this runtime's decoder has, past the size that uses
 *  the table. (Node before 24.23 knows only EUC-KR's 11,000; the app's engine
 *  has all 17,048 of CP949.) */
function everyCharacter(): Uint8Array {
  const one: number[] = []
  const d = new TextDecoder('euc-kr', { fatal: true })
  for (let hi = 0x81; hi < 0xff; hi++) {
    for (let lo = 0x41; lo < 0xff; lo++) {
      try { if (d.decode(new Uint8Array([hi, lo])).length !== 1) continue } catch { continue }
      one.push(hi, lo, 0x2c, 0x0a)
    }
  }
  const out = new Uint8Array(Math.ceil((CP949_TABLE_BYTES + 1) / one.length) * one.length)
  for (let i = 0; i < out.length; i += one.length) out.set(one, i)
  return out
}

describe('decodeText on a large CP949 file', () => {
  it('reads every character as the browser does, without its slow decoder', () => {
    const bytes = everyCharacter()
    const expected = reference(bytes)
    const spy = vi.spyOn(TextDecoder.prototype, 'decode')
    const text = decodeText(bytes.buffer as ArrayBuffer)
    const wholeByBrowser = spy.mock.calls.some(([b], i) =>
      (b as Uint8Array)?.byteLength === bytes.length && (spy.mock.contexts[i] as TextDecoder).encoding === 'euc-kr')
    spy.mockRestore()
    expect(text === expected).toBe(true)
    expect(wholeByBrowser).toBe(false)
  })

  it.each([
    ['a lead byte at the very end', [0xb0]],
    ['a byte no character has', [0x41, 0xff, 0x41]],
    ['a pair that is not a character', [0xc9, 0x20, 0x42]],
  ])('falls back to the browser for %s', (_, tail) => {
    const head = everyCharacter()
    const bytes = new Uint8Array(head.length + tail.length)
    bytes.set(head)
    bytes.set(tail, head.length)
    expect(decodeText(bytes.buffer as ArrayBuffer) === reference(bytes)).toBe(true)
  })
})
