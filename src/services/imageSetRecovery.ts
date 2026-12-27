// An image collection as bytes that still mean something after a restart.
//
// A collection's manifest (services/imageSet.ts) names its pictures by ids
// that live only as long as the app, so autosave used to skip an edited one:
// a crash lost the cropped photo. Here each picture is written as its path
// when it is on disk as it is, and as its bytes when it is not — edited here,
// picked in the web way, taken out of a ZIP.

import type { ImageSetEntry } from '../types/viewerDoc'
import { manifestFile, readManifest } from './imageSet'
import { sourceById, sourceFromBytes, sourceFromPath, type ImageSource } from './imageSources'

const MAGIC = 'WZIMAGESET1\n'

interface PackedSource { name: string; path?: string; size?: number; edited?: boolean; at?: number; length?: number }
interface PackedEntry { i: number; page?: number }
interface Header { name: string; start: number; sources: PackedSource[]; entries: PackedEntry[]; saved?: PackedEntry[] }

const onDisk = (s: ImageSource) => !!s.path && s.size !== undefined && !s.edited

/**
 * The collection in `file`, and the list it had as last `saved`, which is what
 * tells an edited picture from an untouched one. Null when the pictures that
 * have to be carried come to more than `maxBytes`.
 */
export async function packImageSet(file: Blob, saved: ImageSetEntry[] | null, maxBytes: number): Promise<ArrayBuffer | null> {
  const now = readManifest(await file.arrayBuffer())
  const ids = [...new Set([...now.entries, ...(saved ?? [])].map(e => e.src))]
  const list = ids.map(sourceById)
  if (list.reduce((sum, s) => sum + (onDisk(s) ? 0 : s.size ?? 0), 0) > maxBytes) return null

  const blobs: ArrayBuffer[] = []
  const sources: PackedSource[] = []
  let at = 0
  for (const s of list) {
    if (onDisk(s)) { sources.push({ name: s.name, path: s.path, size: s.size }); continue }
    const bytes = await s.read()
    if (at + bytes.byteLength > maxBytes) return null
    sources.push({ name: s.name, edited: s.edited, at, length: bytes.byteLength })
    blobs.push(bytes)
    at += bytes.byteLength
  }
  const entriesOf = (entries: ImageSetEntry[]): PackedEntry[] => entries.map(e => ({ i: ids.indexOf(e.src), page: e.page }))
  const header: Header = {
    name: now.name, start: now.start, sources, entries: entriesOf(now.entries),
    saved: saved ? entriesOf(saved) : undefined,
  }
  const json = new TextEncoder().encode(JSON.stringify(header))
  const out = new Uint8Array(MAGIC.length + 4 + json.length + at)
  out.set(new TextEncoder().encode(MAGIC))
  new DataView(out.buffer).setUint32(MAGIC.length, json.length, true)
  let pos = MAGIC.length + 4
  out.set(json, pos)
  pos += json.length
  for (const b of blobs) { out.set(new Uint8Array(b), pos); pos += b.byteLength }
  return out.buffer
}

/** What `packImageSet` wrote, as a collection to open; null for anything else. */
export function unpackImageSet(bytes: ArrayBuffer): { file: File; saved: ImageSetEntry[] | null } | null {
  const u8 = new Uint8Array(bytes)
  if (new TextDecoder().decode(u8.subarray(0, MAGIC.length)) !== MAGIC) return null
  const from = MAGIC.length + 4
  const size = new DataView(bytes).getUint32(MAGIC.length, true)
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(from, from + size))) as Header
  const blobs = from + size
  const ids = header.sources.map(s => (s.path !== undefined
    ? sourceFromPath(s.path, s.name, s.size ?? 0)
    : sourceFromBytes(s.name, bytes.slice(blobs + s.at!, blobs + s.at! + s.length!), s.edited ? { edited: true } : {})).id)
  const entriesOf = (list: PackedEntry[]): ImageSetEntry[] =>
    list.map(e => (e.page === undefined ? { src: ids[e.i] } : { src: ids[e.i], page: e.page }))
  return { file: manifestFile(header.name, entriesOf(header.entries), header.start), saved: header.saved ? entriesOf(header.saved) : null }
}
