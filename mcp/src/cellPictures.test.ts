// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { writeXlsx } from 'hucre/xlsx'
import { callTool } from './tools.js'
import { sheetText, PICTURE_CELL } from './docText.js'

/**
 * Pictures placed in a cell — Excel's "Place in Cell" and WPS's
 * =DISPIMG("id",1) — are read by OCR as well as the pictures drawn over a
 * sheet. The workbooks are made as Excel and WPS save them.
 */

const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RD = 'http://schemas.microsoft.com/office/spreadsheetml/2017/richdata'
const RED = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1, 1])
const BLUE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 2, 2, 2])

const cell = (xml: string, ref: string, to: string) => {
  const re = new RegExp(`<c r="${ref}"[^>]*?(?:/>|>[\\s\\S]*?</c>)`)
  if (!re.test(xml)) throw new Error(`no cell ${ref}`)
  return xml.replace(re, to)
}

/**
 * Sheet "제품": B2 an Excel picture, B3 a WPS picture, B4 the same WPS
 * picture again, B6 an Excel picture alone in the last row.
 */
async function workbook(): Promise<Buffer> {
  const base = await writeXlsx({ sheets: [{
    name: '제품',
    rows: [['이름', '사진'], ['사과', 'x'], ['배', 'x'], ['감', 'x'], ['귤', ''], [null, 'x']],
  }] }) as Uint8Array
  const zip = await JSZip.loadAsync(base)
  const path = 'xl/worksheets/sheet1.xml'
  let xml = await zip.file(path)!.async('string')
  xml = cell(xml, 'B2', '<c r="B2" t="e" vm="1"><v>#VALUE!</v></c>')
  xml = cell(xml, 'B3', '<c r="B3" t="str"><f>_xlfn.DISPIMG("ID_SEAL",1)</f><v>=DISPIMG("ID_SEAL",1)</v></c>')
  xml = cell(xml, 'B4', '<c r="B4" t="str"><f>_xlfn.DISPIMG("ID_SEAL",1)</f><v>=DISPIMG("ID_SEAL",1)</v></c>')
  xml = cell(xml, 'B6', '<c r="B6" t="e" vm="1"><v>#VALUE!</v></c>')
  zip.file(path, xml)
  zip.file('xl/metadata.xml', `<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xlrd="${RD}"><metadataTypes count="1"><metadataType name="XLRICHVALUE"/></metadataTypes><futureMetadata name="XLRICHVALUE" count="1"><bk><extLst><ext uri="{3e2802c4-a4d2-4d8b-9148-e3be6c30e623}"><xlrd:rvb i="0"/></ext></extLst></bk></futureMetadata><valueMetadata count="1"><bk><rc t="1" v="0"/></bk></valueMetadata></metadata>`)
  zip.file('xl/richData/rdrichvaluestructure.xml', `<rvStructures xmlns="${RD}" count="1"><s t="_localImage"><k n="_rvRel:LocalImageIdentifier" t="i"/><k n="CalcOrigin" t="i"/></s></rvStructures>`)
  zip.file('xl/richData/rdrichvalue.xml', `<rvData xmlns="${RD}" count="1"><rv s="0"><v>0</v><v>5</v></rv></rvData>`)
  zip.file('xl/richData/richValueRel.xml', `<richValueRels xmlns="http://schemas.microsoft.com/office/spreadsheetml/2022/richvaluerel" xmlns:r="${R}"><rel r:id="rId1"/></richValueRels>`)
  zip.file('xl/richData/_rels/richValueRel.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/image" Target="../media/image1.png"/></Relationships>`)
  zip.file('xl/media/image1.png', RED)
  zip.file('xl/cellimages.xml', `<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="${R}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData"><etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="ID_SEAL" descr="seal"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill><xdr:spPr/></xdr:pic></etc:cellImage></etc:cellImages>`)
  zip.file('xl/_rels/cellimages.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/image" Target="media/image2.png"/></Relationships>`)
  zip.file('xl/media/image2.png', BLUE)
  const rels = 'xl/_rels/workbook.xml.rels'
  zip.file(rels, (await zip.file(rels)!.async('string')).replace('</Relationships>',
    `<Relationship Id="rIdM1" Type="${R}/sheetMetadata" Target="metadata.xml"/>`
    + '<Relationship Id="rIdM2" Type="http://schemas.microsoft.com/office/2017/06/relationships/rdRichValue" Target="richData/rdrichvalue.xml"/>'
    + '<Relationship Id="rIdM3" Type="http://schemas.microsoft.com/office/2017/06/relationships/rdRichValueStructure" Target="richData/rdrichvaluestructure.xml"/>'
    + '<Relationship Id="rIdM4" Type="http://schemas.microsoft.com/office/2022/10/relationships/richValueRel" Target="richData/richValueRel.xml"/>'
    + '<Relationship Id="rIdC1" Type="http://www.wps.cn/officeDocument/2017/relationships/cellimage" Target="cellimages.xml"/>'
    + '</Relationships>'))
  return zip.generateAsync({ type: 'nodebuffer' })
}

let dir = ''
const savedApp = process.env.WZPDF_APP
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wz-mcp-cellpic-'))
  writeFileSync(join(dir, '제품.xlsx'), await workbook())
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => {
  if (savedApp === undefined) delete process.env.WZPDF_APP
  else process.env.WZPDF_APP = savedApp
})

describe('pictures placed in a cell', () => {
  it('marks each picture cell in the text and hands its picture over with its address', async () => {
    const [s] = await sheetText(new Uint8Array(await workbook()), '제품.xlsx')
    const lines = s.text.split('\n')
    expect(lines[1]).toBe(`사과\t${PICTURE_CELL}`)
    expect(lines[2]).toBe(`배\t${PICTURE_CELL}`)
    // Never the #VALUE! or formula the cell holds.
    expect(s.text).not.toMatch(/#VALUE!|DISPIMG/)
    // A row holding only a picture is data, not trailing layout.
    expect(s.rowCount).toBe(6)
    expect(lines[5]).toBe(`\t${PICTURE_CELL}`)
    expect(s.pictures.map(p => p.cell)).toEqual(['B2', 'B3', 'B4', 'B6'])
    expect([...s.pictures[0].bytes]).toEqual([...RED])
    expect([...s.pictures[1].bytes]).toEqual([...BLUE])
    // The same picture in two cells is one picture to read.
    expect(s.pictures[1].key).toBe(s.pictures[2].key)
  })

  it('hands over only the pictures in the rows read', async () => {
    const [s] = await sheetText(new Uint8Array(await workbook()), '제품.xlsx', { startRow: 3, maxRows: 2 })
    expect(s.pictures.map(p => p.cell)).toEqual(['B3', 'B4'])
  })

  it('sends the pictures to OCR in images mode, and only then', async () => {
    process.env.WZPDF_APP = join(dir, 'missing', 'WZ PDF.exe')
    const off = await callTool('doc_get_text', { file: join(dir, '제품.xlsx'), ocr: 'off' })
    expect(off).toContain(`사과\t${PICTURE_CELL}`)
    expect(off).not.toContain('OCR unavailable')
    // auto: the sheet has text of its own, so the app is never asked.
    expect(await callTool('doc_get_text', { file: join(dir, '제품.xlsx') })).not.toContain('OCR unavailable')
    const images = await callTool('doc_get_text', { file: join(dir, '제품.xlsx'), ocr: 'images' })
    expect(images).toContain('(OCR unavailable')
    expect(images).toContain(`사과\t${PICTURE_CELL}`)
  })
})
