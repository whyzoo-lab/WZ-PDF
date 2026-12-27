import { afterEach, describe, expect, it, vi } from 'vitest'
import { manifestFile, readManifest, sourceById, sourceFromBytes, sourceFromFile } from './imageSet'
import { sourceFromPath } from './imageSources'
import { packImageSet, unpackImageSet } from './imageSetRecovery'

const bytes = (...n: number[]) => new Uint8Array(n).buffer
const readFile = vi.fn(async () => bytes(7, 7))
const MAX = 1000
const withApi = () => { (window as unknown as { electronAPI: unknown }).electronAPI = { readFile, readFileRange: vi.fn() } }
afterEach(() => { delete (window as unknown as { electronAPI?: unknown }).electronAPI; vi.clearAllMocks() })

describe('an image collection kept for recovery', () => {
  it('comes back with its edited pictures, order and pages', async () => {
    withApi()
    const onDisk = sourceFromPath('C:\\p\\a.jpg', 'a.jpg', 2)
    const original = sourceFromPath('C:\\p\\b.jpg', 'b.jpg', 2)
    const edited = sourceFromBytes('b_edited.jpg', bytes(1, 2, 3), { edited: true })
    const tiff = sourceFromPath('C:\\p\\c.tif', 'c.tif', 2)
    const saved = [{ src: onDisk.id }, { src: original.id }, { src: tiff.id, page: 1 }]
    const now = manifestFile('p', [{ src: onDisk.id }, { src: edited.id }, { src: tiff.id, page: 1 }], 1)

    const packed = await packImageSet(now, saved, MAX)
    expect(readFile).not.toHaveBeenCalled()          // pictures on disk are named, not copied
    const back = unpackImageSet(packed!)!
    const m = readManifest(await back.file.arrayBuffer())
    expect([m.name, m.start, m.entries.map(e => e.page)]).toEqual(['p', 1, [undefined, undefined, 1]])
    const [a, b] = m.entries.map(e => sourceById(e.src))
    expect([a.name, a.path, a.edited]).toEqual(['a.jpg', 'C:\\p\\a.jpg', undefined])
    expect([b.name, b.edited, [...new Uint8Array(await b.read())]]).toEqual(['b_edited.jpg', true, [1, 2, 3]])
    // Unchanged pictures are the same source in both, so only the edit differs.
    expect(back.saved!.map(e => e.src === m.entries[0].src)).toEqual([true, false, false])
    expect(sourceById(back.saved![1].src).name).toBe('b.jpg')
  })

  it('keeps pictures that are nowhere on disk by their bytes', async () => {
    const picked = sourceFromFile(new File([new Uint8Array([9, 8])], 'x.png'))
    const f = manifestFile('x', [{ src: picked.id }])
    const back = unpackImageSet((await packImageSet(f, null, MAX))!)!
    const [e] = readManifest(await back.file.arrayBuffer()).entries
    expect([...new Uint8Array(await sourceById(e.src).read())]).toEqual([9, 8])
  })

  it('gives up over the limit, and is not mistaken for another document', async () => {
    const big = sourceFromBytes('big.png', new ArrayBuffer(MAX + 1))
    expect(await packImageSet(manifestFile('b', [{ src: big.id }]), null, MAX)).toBeNull()
    expect(unpackImageSet(new TextEncoder().encode('%PDF-1.7').buffer as ArrayBuffer)).toBeNull()
  })
})
