// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { decodeHeic, heicSize } from './heicDecode'

// Made-up pictures: ffmpeg's testsrc2 pattern encoded with libx265 and wrapped
// in a HEIF container (64 x 48). The second carries an `irot` turning it a
// quarter, as iPhones store a photo taken upright.
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url)))

describe('heicDecode', () => {
  it('reads the size without decoding the pixels', async () => {
    expect(await heicSize(fixture('testsrc-64x48.heic'))).toEqual({ width: 64, height: 48, alpha: false })
  })

  it('applies the rotation the file asks for', async () => {
    expect(await heicSize(fixture('testsrc-64x48-rot90.heic'))).toMatchObject({ width: 48, height: 64 })
    const img = await decodeHeic(fixture('testsrc-64x48-rot90.heic'))
    expect([img.width, img.height]).toEqual([48, 64])
  })

  it('decodes to tightly packed RGBA', async () => {
    const img = await decodeHeic(fixture('testsrc-64x48.heic'))
    expect([img.width, img.height]).toEqual([64, 48])
    expect(img.data.length).toBe(64 * 48 * 4)
    // Opaque, and not blank: testsrc2 is a coloured pattern.
    const alpha = new Set<number>(), colours = new Set<number>()
    for (let i = 0; i < img.data.length; i += 4) {
      alpha.add(img.data[i + 3])
      colours.add((img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2])
    }
    expect([...alpha]).toEqual([255])
    expect(colours.size).toBeGreaterThan(20)
  })

  it('refuses bytes that are not a HEIF picture', async () => {
    await expect(heicSize(new TextEncoder().encode('not a picture at all'))).rejects.toThrow()
    const cut = fixture('testsrc-64x48.heic').slice(0, 600)
    await expect(decodeHeic(cut)).rejects.toThrow()
  })
})
