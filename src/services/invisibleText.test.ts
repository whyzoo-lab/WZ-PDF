// @vitest-environment node
//
// The text layer read back the way a reader copies and searches it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { PDFDocument, degrees } from '@cantoo/pdf-lib'
import { drawInvisibleRuns, embedTextFont } from './pdfExporter'

const require = createRequire(import.meta.url)
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href
const FONT = readFileSync(new URL('../../public/fonts/NotoSansKR-Regular.otf', import.meta.url))

beforeAll(() => {
  vi.stubGlobal('document', { baseURI: 'http://app.test/' })
  vi.stubGlobal('fetch', async () => new Response(FONT))
})
afterAll(() => { vi.unstubAllGlobals() })

async function written(text: string, angle = 0) {
  const doc = await PDFDocument.create()
  const page = doc.addPage([600, 600])
  drawInvisibleRuns(page, await embedTextFont(doc), [{ text, x: 100, y: 200, width: 240, height: 30, angle }])
  const saved = await pdfjs.getDocument({ data: await doc.save() }).promise
  const p = await saved.getPage(1)
  const items = (await p.getTextContent()).items.filter(i => 'str' in i && i.str) as { str: string; transform: number[]; width: number }[]
  const ops = await p.getOperatorList()
  return { text: items.map(i => i.str).join(''), items, ops }
}

describe('drawInvisibleRuns', () => {
  it('keeps symbols the font has no glyph for', async () => {
    // Taken from real HWP files: bullets, circled digits, Hancom's private-use ones.
    const line = '가∙나 ❍ ➍항목 \u{F02B1}\u{F06D} 끝․'
    expect((await written(line)).text).toBe(line)
    expect((await written('❍')).text).toBe('❍')
  })

  it('keeps more different symbols than one font has codes for', async () => {
    const many = Array.from({ length: 300 }, (_, i) => String.fromCodePoint(0xF0000 + i)).join('')
    expect((await written(many)).text).toBe(many)
  })

  it('still spans the width of the words under it, whichever way they run', async () => {
    const flat = await written('가나 ❍ 다라')
    expect(flat.items[0].transform[4]).toBeCloseTo(100, 0)
    const last = flat.items.at(-1)!
    expect(last.transform[4] + last.width).toBeCloseTo(340, 0)

    const up = (await written('가나 ❍ 다라', 90)).items.at(-1)!
    expect(up.transform[4]).toBeCloseTo(100, 0)
    expect(up.transform[5]).toBeGreaterThan(300)
  })

  it('writes ordinary text as before: one piece', async () => {
    expect((await written('계약서 2026')).items.map(i => i.str)).toEqual(['계약서 2026'])
  })

  it('draws on a turned page too', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 600]); page.setRotation(degrees(90))
    drawInvisibleRuns(page, await embedTextFont(doc), [{ text: '①❍', x: 10, y: 10, width: 40, height: 20, angle: 90 }])
    const saved = await pdfjs.getDocument({ data: await doc.save() }).promise
    const items = (await (await saved.getPage(1)).getTextContent()).items
    expect(items.map(i => ('str' in i ? i.str : '')).join('')).toBe('①❍')
  })
})
