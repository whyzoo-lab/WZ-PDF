import { describe, it, expect } from 'vitest'
import { findExif, insertExif, keepExif, readExif } from './exif'

type Entry = [tag: number, type: number, value: number[] | string]
const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 }

/** A TIFF block with IFD0, an Exif IFD, a GPS IFD and a thumbnail IFD. */
function tiff(ifd0: Entry[], exif: Entry[], gps: Entry[] = [], le = true, thumb?: string): Uint8Array {
  const buf = new Uint8Array(4096)
  const v = new DataView(buf.buffer)
  buf.set(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a])
  let data = 1024
  const put = (at: number, entries: Entry[], next = 0) => {
    v.setUint16(at, entries.length, le)
    entries.forEach(([tag, type, value], i) => {
      const e = at + 2 + i * 12
      const nums = typeof value === 'string' ? [...value].map(c => c.charCodeAt(0)).concat(0) : value
      const count = type === 5 ? nums.length / 2 : nums.length
      v.setUint16(e, tag, le); v.setUint16(e + 2, type, le); v.setUint32(e + 4, count, le)
      const bytes = count * SIZE[type]
      const to = bytes <= 4 ? e + 8 : data
      if (bytes > 4) { v.setUint32(e + 8, data, le); data += bytes + (bytes & 1) }
      nums.forEach((n, k) => {
        if (type === 3) v.setUint16(to + k * 2, n, le)
        else if (type === 4 || type === 5) v.setUint32(to + k * 4, n, le)
        else buf[to + k] = n
      })
    })
    v.setUint32(at + 2 + entries.length * 12, next, le)
  }
  v.setUint32(4, 8, le)
  put(8, [...ifd0, [0x8769, 4, [400]], ...(gps.length ? [[0x8825, 4, [700]] as Entry] : [])], thumb ? 900 : 0)
  put(400, exif)
  if (gps.length) put(700, gps)
  if (thumb) { put(900, [[0x0201, 4, [2000]], [0x0202, 4, [thumb.length]]]); buf.set(new TextEncoder().encode(thumb), 2000) }
  return buf
}

const jpeg = (t?: Uint8Array) => {
  const head = [0xff, 0xd8]
  const rest = [0xff, 0xdb, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 9, 0xff, 0xd9]
  if (!t) return new Uint8Array([...head, ...rest])
  const len = t.length + 8
  return new Uint8Array([...head, 0xff, 0xe1, len >> 8, len & 255, 0x45, 0x78, 0x69, 0x66, 0, 0, ...t, ...rest])
}

const IFD0: Entry[] = [[0x010f, 2, 'Acme'], [0x0110, 2, 'Phone 9'], [0x0112, 3, [6]]]
const EXIF: Entry[] = [
  [0x829a, 5, [1, 120]], [0x829d, 5, [18, 10]], [0x8827, 3, [200]], [0x9003, 2, '2026:10:03 14:22:10'],
  [0x927c, 7, Array(64).fill(77)], [0x920a, 5, [57, 10]], [0xa434, 2, 'Wide 24mm'],
]
const GPS: Entry[] = [[1, 2, 'N'], [2, 5, [37, 1, 30, 1, 0, 1]], [3, 2, 'E'], [4, 5, [127, 1, 0, 1, 36, 1]]]

describe('reading a photo\'s EXIF', () => {
  for (const le of [true, false]) {
    it(`${le ? 'little' : 'big'}-endian`, () => {
      const t = findExif(jpeg(tiff(IFD0, EXIF, GPS, le)))
      expect(readExif(t!)).toEqual({
        make: 'Acme', model: 'Phone 9', lens: 'Wide 24mm', takenAt: '2026-10-03 14:22:10',
        exposure: '1/120', fNumber: 1.8, iso: 200, focalLength: 5.7, latitude: 37.5, longitude: 127.01,
      })
    })
  }

  it('finds it in PNG, WebP and HEIC too', () => {
    const t = tiff(IFD0, EXIF)
    const be = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...be(t.length), 0x65, 0x58, 0x49, 0x66, ...t, 0, 0, 0, 0])
    const webp = new Uint8Array([...'RIFF\0\0\0\0WEBPEXIF'].map(c => c.charCodeAt(0)).concat([t.length & 255, t.length >> 8, 0, 0], [...t]))
    const heic = new Uint8Array([0, 0, 0, 16, ...[...'ftypheic'].map(c => c.charCodeAt(0)), 0, 0, 0, 0, 0, 0, 0, 6, 0x45, 0x78, 0x69, 0x66, 0, 0, ...t])
    for (const b of [png, webp, heic]) expect(readExif(findExif(b)!).model).toBe('Phone 9')
  })

  it('has nothing to say about a picture without any, or a broken block', () => {
    expect(findExif(jpeg())).toBeNull()
    expect(readExif(new Uint8Array([0x49, 0x49, 0x2a, 0, 255, 255, 255, 255]))).toEqual({})
    const t = tiff(IFD0, EXIF)
    for (let n = 0; n < t.length; n += 37) expect(() => readExif(t.subarray(0, n))).not.toThrow()
  })
})

describe('carrying it to the edited picture', () => {
  it('keeps when, where and with what — not the old thumbnail, orientation or maker notes', () => {
    const kept = keepExif(tiff(IFD0, EXIF, GPS, true, 'OLD-THUMBNAIL'))!
    const out = insertExif(jpeg(), kept)
    expect(readExif(findExif(out)!)).toMatchObject({ make: 'Acme', takenAt: '2026-10-03 14:22:10', fNumber: 1.8, latitude: 37.5 })
    const text = String.fromCharCode(...out)
    expect(text).not.toContain('OLD-THUMBNAIL')
    expect(text).not.toContain('MMMMMMMM')
    // Turned pixels with the old "turn me" tag would be turned twice.
    expect(kept.length).toBeLessThan(700)
    const v = new DataView(kept.buffer, kept.byteOffset)
    const tags = Array.from({ length: v.getUint16(8, true) }, (_, i) => v.getUint16(10 + i * 12, true))
    expect(tags).not.toContain(0x0112)
  })

  it('leaves the rest of the JPEG as it was', () => {
    const src = jpeg()
    const out = insertExif(src, keepExif(tiff(IFD0, EXIF))!)
    expect([...out.subarray(out.length - (src.length - 2))]).toEqual([...src.subarray(2)])
    expect([...out.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xe1])
  })

  it('is nothing when there is nothing to keep', () => {
    expect(keepExif(new Uint8Array(4))).toBeNull()
  })
})
