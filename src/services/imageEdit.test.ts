import { describe, it, expect } from 'vitest'
import {
  cropSide, cropTo, dragCrop, editMatrix, editedFileName, flip, isUnchanged, largestCrop, limitProblem, mapPoint, outputFormat, outputSize,
  qualityLevel, remapForEdit, resizedFileName, resizeSide, startEdit, turnBy, turnedSize,
} from './imageEdit'
import type { Annotation } from '../types/annotation'

const PHOTO = { width: 4000, height: 3000 }

describe('turning and flipping', () => {
  it('starts as the picture itself', () => {
    const e = startEdit(PHOTO)
    expect(outputSize(e)).toEqual(PHOTO)
    expect(isUnchanged(e, PHOTO)).toBe(true)
  })

  it('a quarter turn swaps the sides and carries the crop along', () => {
    const e = cropTo(startEdit(PHOTO), { x: 0, y: 0, width: 1000, height: 500 })
    const right = turnBy(e, PHOTO, 90)
    expect(turnedSize(PHOTO, right.turn)).toEqual({ width: 3000, height: 4000 })
    // The top left corner of the picture is now its top right.
    expect(right.crop).toEqual({ x: 2500, y: 0, width: 500, height: 1000 })
    expect(turnBy(right, PHOTO, -90)).toEqual(e)
  })

  it('four turns come back to the start', () => {
    let e = startEdit(PHOTO)
    for (let i = 0; i < 4; i++) e = turnBy(e, PHOTO, 90)
    expect(isUnchanged(e, PHOTO)).toBe(true)
  })

  it('a flip after a turn mirrors what is on screen', () => {
    const e = flip(turnBy(startEdit(PHOTO), PHOTO, 90), PHOTO, 'h')
    // Turned right, the source's top left is at the top right; mirrored, the top left.
    expect(mapPoint(e, PHOTO, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 })
    expect(mapPoint(e, PHOTO, { x: 4000, y: 0 })).toEqual({ x: 0, y: 4000 })
  })

  it('a turn after a flip still turns what is on screen', () => {
    const flipped = flip(startEdit(PHOTO), PHOTO, 'h')
    const p = { x: 300, y: 200 }
    const before = mapPoint(flipped, PHOTO, p)
    const after = mapPoint(turnBy(flipped, PHOTO, 90), PHOTO, p)
    expect(after).toEqual({ x: PHOTO.height - before.y, y: before.x })
  })

  it('draws with the same mapping it computes with', () => {
    let e = cropTo(startEdit(PHOTO), { x: 100, y: 200, width: 2000, height: 1000 })
    e = flip(turnBy(e, PHOTO, -90), PHOTO, 'v')
    const [a, b, c, d, tx, ty] = editMatrix(e, PHOTO)
    const p = { x: 123, y: 456 }
    const m = mapPoint(e, PHOTO, p)
    expect(a * p.x + c * p.y + tx).toBeCloseTo(m.x)
    expect(b * p.x + d * p.y + ty).toBeCloseTo(m.y)
  })
})

describe('resizing', () => {
  it('one side, the other following', () => {
    expect(resizeSide(PHOTO, PHOTO, 'width', 1920, 'px', true)).toEqual({ width: 1920, height: 1440 })
    expect(resizeSide(PHOTO, PHOTO, 'height', 600, 'px', true)).toEqual({ width: 800, height: 600 })
  })

  it('by percent of the picture as it is', () => {
    expect(resizeSide(PHOTO, { width: 10, height: 10 }, 'width', 25, 'percent', true)).toEqual({ width: 1000, height: 750 })
  })

  it('each side on its own when they are not linked', () => {
    expect(resizeSide(PHOTO, PHOTO, 'width', 1000, 'px', false)).toEqual({ width: 1000, height: 3000 })
    expect(resizeSide(PHOTO, { width: 1000, height: 3000 }, 'height', 50, 'percent', false)).toEqual({ width: 1000, height: 1500 })
  })

  it('never comes out empty', () => {
    const thin = { width: 10, height: 1000 }
    expect(resizeSide(thin, thin, 'height', 10, 'px', true)).toEqual({ width: 1, height: 10 })
  })

  it('refuses sizes a canvas cannot hold, by name', () => {
    expect(limitProblem(PHOTO, PHOTO)).toBeNull()
    expect(limitProblem(PHOTO, { width: 40000, height: 30000 })).toBe('output')
    expect(limitProblem({ width: 30000, height: 20000 }, PHOTO)).toBe('source')
  })

  it('names a quality', () => {
    expect([10, 50, 80, 100].map(qualityLevel)).toEqual(['low', 'medium', 'high', 'best'])
  })
})

describe('cropping', () => {
  const bounds = { width: 1000, height: 800 }
  const crop = { x: 200, y: 200, width: 400, height: 400 }

  it('moves inside the picture only', () => {
    expect(dragCrop(crop, 'move', 5000, -5000, bounds, null)).toEqual({ x: 600, y: 0, width: 400, height: 400 })
  })

  it('drags an edge, and a corner', () => {
    expect(dragCrop(crop, 'e', 100, 999, bounds, null)).toEqual({ x: 200, y: 200, width: 500, height: 400 })
    expect(dragCrop(crop, 'nw', -300, 50, bounds, null)).toEqual({ x: 0, y: 250, width: 600, height: 350 })
  })

  it('does not turn inside out', () => {
    expect(dragCrop(crop, 'w', 9999, 0, bounds, null)).toEqual({ x: 599, y: 200, width: 1, height: 400 })
  })

  it('keeps a ratio, from the opposite corner, inside the picture', () => {
    const r = dragCrop(crop, 'se', 2000, 0, bounds, 1)
    expect(r).toEqual({ x: 200, y: 200, width: 600, height: 600 })
    const n = dragCrop(crop, 'nw', 100, 0, bounds, 2)
    expect(n.width / n.height).toBeCloseTo(2, 1)
    expect(n.x + n.width).toBe(600)
    expect(n.y + n.height).toBe(600)
  })

  it('takes a typed size, and stays inside', () => {
    expect(cropSide(crop, 'width', 900, bounds, null)).toEqual({ x: 100, y: 200, width: 900, height: 400 })
    expect(cropSide(crop, 'height', 300, bounds, 2)).toEqual({ x: 200, y: 200, width: 600, height: 300 })
    expect(cropSide(crop, 'height', 5000, bounds, 1)).toEqual({ x: 200, y: 0, width: 800, height: 800 })
  })

  it('takes the largest area of a ratio', () => {
    expect(largestCrop(bounds, 1)).toEqual({ x: 100, y: 0, width: 800, height: 800 })
    expect(largestCrop(bounds, 16 / 9)).toEqual({ x: 0, y: 118, width: 1000, height: 563 })
  })
})

describe('the file written', () => {
  it('stays the format it was where the browser can write it', () => {
    expect(outputFormat('jpeg', false)).toBe('jpeg')
    expect(outputFormat('png', true)).toBe('png')
    expect(outputFormat('webp', true)).toBe('webp')
  })

  it('becomes JPEG or PNG where it cannot', () => {
    expect(outputFormat('heic', false)).toBe('jpeg')
    expect(outputFormat('heic', true)).toBe('png')
    expect(outputFormat('tiff', true)).toBe('png')
    expect(outputFormat('bmp', false)).toBe('png')
    expect(outputFormat('gif', true)).toBe('png')
  })

  it('has a name that cannot replace the original by accident', () => {
    expect(editedFileName('IMG_1.HEIC', 'jpeg')).toBe('IMG_1_edited.jpg')
    expect(editedFileName('IMG_1_edited.jpg', 'jpeg')).toBe('IMG_1_edited.jpg')
    expect(editedFileName('photo.JPEG', 'jpeg')).toBe('photo_edited.JPEG')
    expect(editedFileName('scan.tif', 'png', 2)).toBe('scan_p3_edited.png')
    expect(resizedFileName('IMG_1.HEIC', { width: 1086, height: 1448 }, 'jpeg')).toBe('IMG_1_1086x1448.jpg')
  })
})

describe('marks on an edited picture', () => {
  // A 1000 x 800 picture is a page of 1000 x 800 points.
  const size = { width: 1000, height: 800 }
  const stamp = { id: 's', type: 'stamp', page: 1, x: 300, y: 300, width: 100, height: 50, rotation: 0, src: '' } as Annotation

  it('stay on the same spot after a crop, and go with what is cut off', () => {
    const e = cropTo(startEdit(size), { x: 200, y: 200, width: 400, height: 400 })
    const off = { ...stamp, id: 'o', x: 800 } as Annotation
    const other = { ...stamp, id: 'p', page: 2 } as Annotation
    const out = remapForEdit([stamp, off, other], 1, e, size)
    expect(out.map(a => a.id)).toEqual(['s', 'p'])
    expect(out[0]).toMatchObject({ x: 100, y: 100, width: 100, height: 50 })
    expect(out[1]).toBe(other)
  })

  it('stay upright when the picture turns', () => {
    const [s] = remapForEdit([stamp], 1, turnBy(startEdit(size), size, 90), size)
    // Centre (350, 325) → turned (475, 350).
    expect(s).toMatchObject({ x: 425, y: 325, width: 100, height: 50, rotation: 0 })
  })

  it('carries every line of a highlight', () => {
    const h = { id: 'h', type: 'highlight', page: 1, x: 100, y: 100, width: 200, height: 20, rotation: 0, rects: [{ x: 100, y: 100, width: 200, height: 20 }] } as unknown as Annotation
    const [r] = remapForEdit([h], 1, turnBy(startEdit(size), size, 90), size)
    expect(r).toMatchObject({ x: 680, y: 100, width: 20, height: 200, rects: [{ x: 680, y: 100, width: 20, height: 200 }] })
  })

  it('accounts for the cap on page size', () => {
    // 4000 px is shown as 1600 pt; the 1000 px kept are 1000 pt, so 2.5x larger.
    const e = cropTo(startEdit(PHOTO), { x: 500, y: 500, width: 1000, height: 1000 })
    const [s] = remapForEdit([stamp], 1, e, PHOTO)
    expect(s).toMatchObject({ x: 250, y: 250, width: 250, height: 125 })
  })
})
