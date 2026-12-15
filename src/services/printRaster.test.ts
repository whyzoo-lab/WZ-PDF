import { describe, expect, it } from 'vitest'
import { MAX_PRINT_PIXELS, PNG_LIMIT_BYTES, encodeForPrint, printScale } from './printRaster'

describe('printScale', () => {
  it('draws a page at 300 dpi', () => {
    expect(printScale(595, 842)).toBeCloseTo(300 / 72, 5)
  })

  it('draws a page too big for that at fewer dots, never past the pixel budget', () => {
    const k = printScale(2384, 3370) // A0
    expect(k).toBeLessThan(300 / 72)
    expect(2384 * k * 3370 * k).toBeLessThanOrEqual(MAX_PRINT_PIXELS * 1.0001)
  })

  it('keeps a long thin page under the canvas side limit', () => {
    const k = printScale(100, 20000)
    expect(20000 * k).toBeLessThanOrEqual(16384)
  })
})

/** A canvas stand-in whose encodings have the sizes given. */
function fakeCanvas(sizes: Record<string, number>) {
  const asked: string[] = []
  const canvas = {
    toBlob(cb: (b: Blob | null) => void, type = 'image/png') {
      asked.push(type)
      cb(new Blob([new Uint8Array(sizes[type])], { type }))
    },
  } as unknown as HTMLCanvasElement
  return { canvas, asked }
}

describe('encodeForPrint', () => {
  it('keeps text lossless: PNG, never JPEG, for an ordinary page', async () => {
    const { canvas, asked } = fakeCanvas({ 'image/png': 1_500_000, 'image/jpeg': 900_000 })
    const blob = await encodeForPrint(canvas)
    expect(blob.type).toBe('image/png')
    expect(asked).toEqual(['image/png'])
  })

  it('takes a JPEG for a photo-like page whose PNG would be huge', async () => {
    const { canvas } = fakeCanvas({ 'image/png': PNG_LIMIT_BYTES + 1, 'image/jpeg': 3_000_000 })
    expect((await encodeForPrint(canvas)).type).toBe('image/jpeg')
  })

  it('keeps the PNG when the JPEG would be no smaller', async () => {
    const { canvas } = fakeCanvas({ 'image/png': PNG_LIMIT_BYTES + 1, 'image/jpeg': PNG_LIMIT_BYTES + 5 })
    expect((await encodeForPrint(canvas)).type).toBe('image/png')
  })
})
