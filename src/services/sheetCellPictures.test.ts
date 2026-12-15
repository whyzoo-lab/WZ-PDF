import { describe, it, expect } from 'vitest'
import JSZip from 'jszip'
import { writeXlsx } from 'hucre/xlsx'
import { loadWorkbook, renderSheetHtml, layoutSheet } from './sheetDoc'

// A 1x1 PNG. Only its bytes matter: the view embeds them as a data URL.
const PNG = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
c => c.charCodeAt(0))

const RD = 'http://schemas.microsoft.com/office/spreadsheetml/2017/richdata'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function addRels(xml: string, rels: string): string {
  return xml.replace('</Relationships>', `${rels}</Relationships>`)
}

/** Replace one cell's element in sheet1.xml. */
function replaceCell(xml: string, ref: string, cell: string): string {
  const re = new RegExp(`<c r="${ref}"[^>]*?(?:/>|>[\\s\\S]*?</c>)`)
  if (!re.test(xml)) throw new Error(`no cell ${ref} in fixture`)
  return xml.replace(re, cell)
}

async function edit(bytes: Uint8Array, change: (zip: JSZip) => Promise<void>): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(bytes)
  await change(zip)
  const out = await zip.generateAsync({ type: 'uint8array' })
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer
}

/**
 * B2 holds a picture placed with Excel's "Place in Cell", stored as Excel
 * stores it: the cell is an error value (#VALUE!) carrying value metadata
 * (vm) that leads, through the rich data parts, to xl/media/image1.png.
 */
async function placeInCellWorkbook(cellAttrs = '') {
  const base = await writeXlsx({
    sheets: [{
      name: 'S',
      columns: [{ width: 10 }, { width: 20 }],
      rows: [['품목', '사진'], ['사과', 'PIC']],
    }],
  }) as Uint8Array
  return edit(base, async zip => {
    const sheet = 'xl/worksheets/sheet1.xml'
    zip.file(sheet, replaceCell(await zip.file(sheet)!.async('string'), 'B2',
      `<c r="B2" t="e" vm="1"${cellAttrs}><v>#VALUE!</v></c>`))
    zip.file('xl/metadata.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xlrd="${RD}">
<metadataTypes count="1"><metadataType name="XLRICHVALUE" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1"/></metadataTypes>
<futureMetadata name="XLRICHVALUE" count="1"><bk><extLst><ext uri="{3e2802c4-a4d2-4d8b-9148-e3be6c30e623}"><xlrd:rvb i="0"/></ext></extLst></bk></futureMetadata>
<valueMetadata count="1"><bk><rc t="1" v="0"/></bk></valueMetadata>
</metadata>`)
    zip.file('xl/richData/rdrichvaluestructure.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rvStructures xmlns="${RD}" count="1"><s t="_localImage"><k n="_rvRel:LocalImageIdentifier" t="i"/><k n="CalcOrigin" t="i"/></s></rvStructures>`)
    zip.file('xl/richData/rdrichvalue.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rvData xmlns="${RD}" count="1"><rv s="0"><v>0</v><v>5</v></rv></rvData>`)
    zip.file('xl/richData/richValueRel.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<richValueRels xmlns="http://schemas.microsoft.com/office/spreadsheetml/2022/richvaluerel" xmlns:r="${REL}"><rel r:id="rId1"/></richValueRels>`)
    zip.file('xl/richData/_rels/richValueRel.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/image" Target="../media/image1.png"/></Relationships>`)
    zip.file('xl/media/image1.png', PNG)
    const rels = 'xl/_rels/workbook.xml.rels'
    zip.file(rels, addRels(await zip.file(rels)!.async('string'),
      `<Relationship Id="rIdM1" Type="${REL}/sheetMetadata" Target="metadata.xml"/>`
      + '<Relationship Id="rIdM2" Type="http://schemas.microsoft.com/office/2017/06/relationships/rdRichValue" Target="richData/rdrichvalue.xml"/>'
      + '<Relationship Id="rIdM3" Type="http://schemas.microsoft.com/office/2017/06/relationships/rdRichValueStructure" Target="richData/rdrichvaluestructure.xml"/>'
      + '<Relationship Id="rIdM4" Type="http://schemas.microsoft.com/office/2022/10/relationships/richValueRel" Target="richData/richValueRel.xml"/>'))
  })
}

/**
 * B2 holds a WPS Office picture: the formula =_xlfn.DISPIMG("ID_SEAL",1),
 * with the picture listed in xl/cellimages.xml under that name.
 */
async function dispimgWorkbook() {
  const base = await writeXlsx({
    sheets: [{ name: 'S', rows: [['품목', '직인'], ['견적', 'PIC']] }],
  }) as Uint8Array
  return edit(base, async zip => {
    const sheet = 'xl/worksheets/sheet1.xml'
    zip.file(sheet, replaceCell(await zip.file(sheet)!.async('string'), 'B2',
      '<c r="B2" t="str"><f>_xlfn.DISPIMG("ID_SEAL",1)</f><v>=DISPIMG("ID_SEAL",1)</v></c>'))
    zip.file('xl/cellimages.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="${REL}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">
<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="ID_SEAL" descr="회사 직인"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill><xdr:spPr/></xdr:pic></etc:cellImage>
</etc:cellImages>`)
    zip.file('xl/_rels/cellimages.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/image" Target="media/image1.png"/></Relationships>`)
    zip.file('xl/media/image1.png', PNG)
    const rels = 'xl/_rels/workbook.xml.rels'
    zip.file(rels, addRels(await zip.file(rels)!.async('string'),
      '<Relationship Id="rIdC1" Type="http://www.wps.cn/officeDocument/2017/relationships/cellimage" Target="cellimages.xml"/>'))
  })
}

function cellAt(html: string, row: number, col: number): HTMLTableCellElement {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const tr = doc.querySelectorAll('tbody tr')[row]
  return Array.from(tr.querySelectorAll('td'))[col] as HTMLTableCellElement
}

describe('pictures placed in a cell', () => {
  it('draws an Excel "Place in Cell" picture inside its cell, fitted to it', async () => {
    const { workbook } = await loadWorkbook(await placeInCellWorkbook(), 'a.xlsx')
    const html = renderSheetHtml(workbook.sheets[0], workbook).html
    const td = cellAt(html, 1, 1)
    const img = td.querySelector('img.wz-cell-img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toMatch(/^data:image\/png;base64,iVBORw0KGgo/)
    // Never the #VALUE! Excel caches in the cell.
    expect(td.textContent).toBe('')
    expect(td.classList.contains('wz-anchor')).toBe(true)
  })

  it('draws a WPS DISPIMG picture, and not the formula text', async () => {
    const { workbook } = await loadWorkbook(await dispimgWorkbook(), 'a.xlsx')
    const html = renderSheetHtml(workbook.sheets[0], workbook).html
    const td = cellAt(html, 1, 1)
    const img = td.querySelector('img.wz-cell-img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('alt')).toBe('회사 직인')
    expect(td.textContent).toBe('')
    expect(html).not.toContain('DISPIMG')
  })

  it('keeps the picture inside the cell box, at its column width and row height', async () => {
    const { workbook } = await loadWorkbook(await placeInCellWorkbook(), 'a.xlsx')
    const layout = layoutSheet(workbook.sheets[0], workbook)
    const html = `${layout.tableOpen}<tbody>${layout.rows(0, layout.rowCount)}</tbody></table>`
    const style = cellAt(html, 1, 1).querySelector('img')!.getAttribute('style')!
    const w = Number(/width:(\d+)px/.exec(style)![1])
    const h = Number(/height:(\d+)px/.exec(style)![1])
    // Column B is 20 characters wide (~145 px), the row Excel's default 20 px:
    // the picture fills the cell less a pixel each side, and keeps its shape.
    expect(w).toBeGreaterThan(130)
    expect(w).toBeLessThan(160)
    expect(h).toBeGreaterThan(10)
    expect(h).toBeLessThanOrEqual(20)
    expect(style).toContain('object-fit:contain')
  })

  it('counts a picture cell when finding how far the sheet reaches', async () => {
    const { workbook } = await loadWorkbook(await placeInCellWorkbook(), 'a.xlsx')
    const sheet = workbook.sheets[0]
    // Clear the values, so the picture is the only thing in column B.
    sheet.rows = sheet.rows!.map(r => [r[0], null])
    const layout = layoutSheet(sheet, workbook)
    expect(layout.columnCount).toBe(1 + 2)
  })

  it('gives find and read-aloud nothing to read in a picture cell', async () => {
    const { workbook } = await loadWorkbook(await dispimgWorkbook(), 'a.xlsx')
    const layout = layoutSheet(workbook.sheets[0], workbook)
    expect(layout.textAt(1, 1)).toBe('')
    expect(layout.textAt(1, 0)).toBe('견적')
  })
})
