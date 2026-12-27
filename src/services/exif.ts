// A photo's EXIF: read for "picture information", and carried over when a
// photo is edited or resized — drawing it on a canvas drops all of it, and
// with it the date the photo was taken, which is what albums sort by.
//
// What is carried is rebuilt from a list of tags, not copied whole. The old
// block also holds a thumbnail of the picture before it was cropped, maker
// notes (some with a preview inside) and the orientation, which has been
// applied to the pixels by then.

export interface PhotoExif {
  make?: string
  model?: string
  lens?: string
  /** "2026-10-03 14:22:10", as the camera's clock said. */
  takenAt?: string
  /** "1/120" or "2" (seconds). */
  exposure?: string
  fNumber?: number
  iso?: number
  /** mm */
  focalLength?: number
  latitude?: number
  longitude?: number
}

const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n))
const isTiff = (b: Uint8Array, i: number) => {
  const h = ascii(b, i, 4)
  return h === 'II*\0' || h === 'MM\0*'
}

/** The EXIF block (it is laid out as a small TIFF) of a picture's bytes. */
export function findExif(b: Uint8Array): Uint8Array | null {
  if (b.length < 12) return null
  if (isTiff(b, 0)) return b
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 10 < b.length && b[i] === 0xff && b[i + 1] !== 0xda) {
      if (b[i + 1] === 0xff) { i++; continue }
      const len = (b[i + 2] << 8) | b[i + 3]
      if (b[i + 1] === 0xe1 && ascii(b, i + 4, 6) === 'Exif\0\0') return b.subarray(i + 10, Math.min(b.length, i + 2 + len))
      i += 2 + len
    }
    return null
  }
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (ascii(b, 1, 3) === 'PNG') {
    for (let i = 8; i + 12 <= b.length;) {
      const len = v.getUint32(i)
      if (ascii(b, i + 4, 4) === 'eXIf') return b.subarray(i + 8, i + 8 + len)
      i += 12 + len
    }
    return null
  }
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    for (let i = 12; i + 8 <= b.length;) {
      const len = v.getUint32(i + 4, true)
      if (ascii(b, i, 4) === 'EXIF') {
        const at = ascii(b, i + 8, 6) === 'Exif\0\0' ? i + 14 : i + 8
        return b.subarray(at, i + 8 + len)
      }
      i += 8 + len + (len & 1)
    }
    return null
  }
  // HEIC keeps it as an item somewhere in the file; its marker is distinct
  // enough to look for ("Exif\0\0" right before a TIFF header).
  if (ascii(b, 4, 4) === 'ftyp') {
    for (let i = b.indexOf(0x45, 12); i >= 0 && i + 14 < b.length; i = b.indexOf(0x45, i + 1)) {
      if (b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0 && isTiff(b, i + 6)) return b.subarray(i + 6)
    }
  }
  return null
}

// ── The TIFF structure ────────────────────────────────────────────────────

/** Bytes a value of each TIFF type takes. */
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]
/** Longest value kept or read: these are names, dates and numbers. */
const MAX_VALUE = 4096

interface Entry { tag: number; type: number; count: number; bytes: Uint8Array }

function reader(b: Uint8Array) {
  const le = b[0] === 0x49
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const u16 = (o: number) => (o + 2 <= b.length ? v.getUint16(o, le) : 0)
  const u32 = (o: number) => (o + 4 <= b.length ? v.getUint32(o, le) : 0)
  const ifd = (at: number): Map<number, Entry> => {
    const out = new Map<number, Entry>()
    if (at < 8 || at + 2 > b.length) return out
    const n = Math.min(u16(at), 512)
    for (let k = 0; k < n; k++) {
      const e = at + 2 + k * 12
      if (e + 12 > b.length) break
      const type = u16(e + 2), count = u32(e + 4)
      const size = (TYPE_BYTES[type] ?? 0) * count
      if (!size || size > MAX_VALUE) continue
      const from = size <= 4 ? e + 8 : u32(e + 8)
      if (from + size > b.length) continue
      out.set(u16(e), { tag: u16(e), type, count, bytes: b.subarray(from, from + size) })
    }
    return out
  }
  const num = (e: Entry | undefined, i = 0): number | undefined => {
    if (!e || i >= e.count) return undefined
    const d = new DataView(e.bytes.buffer, e.bytes.byteOffset, e.bytes.byteLength)
    switch (e.type) {
      case 1: return d.getUint8(i)
      case 3: return d.getUint16(i * 2, le)
      case 4: return d.getUint32(i * 4, le)
      case 5: { const den = d.getUint32(i * 8 + 4, le); return den ? d.getUint32(i * 8, le) / den : undefined }
      default: return undefined
    }
  }
  const text = (e: Entry | undefined): string | undefined => {
    if (!e || e.type !== 2) return undefined
    const s = new TextDecoder().decode(e.bytes).split('\0')[0].trim()
    return s || undefined
  }
  return { le, u32, ifd, num, text }
}

const EXIF_IFD = 0x8769
const GPS_IFD = 0x8825

export function readExif(t: Uint8Array): PhotoExif {
  if (t.length < 8 || !isTiff(t, 0)) return {}
  const r = reader(t)
  const main = r.ifd(r.u32(4))
  const exif = r.ifd(r.num(main.get(EXIF_IFD)) ?? 0)
  const gps = r.ifd(r.num(main.get(GPS_IFD)) ?? 0)
  const out: PhotoExif = {}
  const set = <K extends keyof PhotoExif>(k: K, v: PhotoExif[K] | undefined) => { if (v !== undefined) out[k] = v }
  set('make', r.text(main.get(0x010f)))
  set('model', r.text(main.get(0x0110)))
  set('lens', r.text(exif.get(0xa434)))
  const taken = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/.exec(r.text(exif.get(0x9003)) ?? r.text(main.get(0x0132)) ?? '')
  if (taken && taken[1] !== '0000') out.takenAt = `${taken[1]}-${taken[2]}-${taken[3]} ${taken[4]}`
  const time = r.num(exif.get(0x829a))
  if (time) out.exposure = time < 0.3 ? `1/${Math.round(1 / time)}` : String(Math.round(time * 10) / 10)
  const tenth = (v: number | undefined) => (v ? Math.round(v * 10) / 10 : undefined)
  set('fNumber', tenth(r.num(exif.get(0x829d))))
  set('iso', r.num(exif.get(0x8827)) || undefined)
  set('focalLength', tenth(r.num(exif.get(0x920a))))
  const degrees = (tag: number, negative: string) => {
    const e = gps.get(tag)
    const [d, m, s] = [r.num(e, 0), r.num(e, 1), r.num(e, 2)]
    if (d === undefined || m === undefined) return undefined
    const v = Math.round((d + m / 60 + (s ?? 0) / 3600) * 1e6) / 1e6
    return r.text(gps.get(tag - 1)) === negative ? -v : v
  }
  const lat = degrees(2, 'S'), lon = degrees(4, 'W')
  if (lat !== undefined && lon !== undefined) { out.latitude = lat; out.longitude = lon }
  return out
}

// ── Carrying it over ──────────────────────────────────────────────────────

const KEEP_MAIN = [0x010e, 0x010f, 0x0110, 0x011a, 0x011b, 0x0128, 0x0132, 0x013b, 0x8298]
const KEEP_EXIF = [
  0x829a, 0x829d, 0x8822, 0x8827, 0x9000, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012, 0x9201, 0x9202, 0x9204, 0x9207, 0x9209, 0x920a,
  0x9290, 0x9291, 0x9292, 0xa402, 0xa403, 0xa405, 0xa432, 0xa433, 0xa434,
]

/** A new EXIF block holding only what still holds for the edited picture. */
export function keepExif(t: Uint8Array): Uint8Array | null {
  if (t.length < 8 || !isTiff(t, 0)) return null
  const r = reader(t)
  const main = r.ifd(r.u32(4))
  const pick = (from: Map<number, Entry>, tags?: number[]) =>
    [...from.values()].filter(e => !tags || tags.includes(e.tag)).sort((a, b) => a.tag - b.tag)
  const exif = pick(r.ifd(r.num(main.get(EXIF_IFD)) ?? 0), KEEP_EXIF)
  const gps = pick(r.ifd(r.num(main.get(GPS_IFD)) ?? 0))
  const top = pick(main, KEEP_MAIN)
  if (top.length + exif.length + gps.length === 0) return null

  const pointer = (tag: number): Entry => ({ tag, type: 4, count: 1, bytes: new Uint8Array(4) })
  const ifd0 = [...top, ...(exif.length ? [pointer(EXIF_IFD)] : []), ...(gps.length ? [pointer(GPS_IFD)] : [])].sort((a, b) => a.tag - b.tag)
  const sizeOf = (list: Entry[]) => 6 + list.length * 12 + list.reduce((n, e) => n + (e.bytes.length > 4 ? e.bytes.length + (e.bytes.length & 1) : 0), 0)
  const exifAt = 8 + sizeOf(ifd0)
  const gpsAt = exifAt + (exif.length ? sizeOf(exif) : 0)
  const out = new Uint8Array(gpsAt + (gps.length ? sizeOf(gps) : 0))
  const v = new DataView(out.buffer)
  out.set(t.subarray(0, 4))
  v.setUint32(4, 8, r.le)
  // Values are copied as they are, so the block keeps the original's byte order.
  const write = (at: number, list: Entry[]) => {
    v.setUint16(at, list.length, r.le)
    let data = at + 6 + list.length * 12
    list.forEach((e, i) => {
      const p = at + 2 + i * 12
      v.setUint16(p, e.tag, r.le)
      v.setUint16(p + 2, e.type, r.le)
      v.setUint32(p + 4, e.count, r.le)
      if (e.tag === EXIF_IFD) v.setUint32(p + 8, exifAt, r.le)
      else if (e.tag === GPS_IFD) v.setUint32(p + 8, gpsAt, r.le)
      else if (e.bytes.length <= 4) out.set(e.bytes, p + 8)
      else { v.setUint32(p + 8, data, r.le); out.set(e.bytes, data); data += e.bytes.length + (e.bytes.length & 1) }
    })
  }
  write(8, ifd0)
  if (exif.length) write(exifAt, exif)
  if (gps.length) write(gpsAt, gps)
  return out
}

/** `jpeg` with `t` as its EXIF segment, first in the file as the format asks. */
export function insertExif(jpeg: Uint8Array, t: Uint8Array): Uint8Array {
  const len = t.length + 8
  if (len > 0xffff || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg
  const out = new Uint8Array(jpeg.length + len + 2)
  out.set([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, 0x45, 0x78, 0x69, 0x66, 0, 0])
  out.set(t, 12)
  out.set(jpeg.subarray(2), 12 + t.length)
  return out
}
