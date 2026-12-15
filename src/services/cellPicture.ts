import type { Cell, CellImage, Workbook } from 'hucre'

/**
 * Which picture a cell holds, if any — shared by the sheet view and the MCP
 * server's OCR, so both agree on what a picture cell is.
 *
 * Excel's "Place in Cell" leaves #VALUE! in the cell and the picture in its
 * rich data parts; hucre reads it as an empty cell naming the picture
 * (`cellImage`). WPS Office writes =DISPIMG("<id>",1) instead, its picture
 * listed under that id. hucre 1.4 lists both in `workbook.cellImages`.
 */
export function cellPictureFinder(workbook: Pick<Workbook, 'cellImages'>): (cell: Cell | undefined) => CellImage | undefined {
  const byId = new Map((workbook.cellImages ?? []).map(img => [img.id, img]))
  if (byId.size === 0) return () => undefined
  return cell => {
    if (!cell) return undefined
    const id = cell.cellImage ?? dispimgId(cell.formula)
    return id === undefined ? undefined : byId.get(id)
  }
}

/**
 * The picture id in a WPS Office `=DISPIMG("<id>",1)` formula. The id is
 * bounded so a hostile formula cannot make this scan long.
 */
export function dispimgId(formula: string | undefined): string | undefined {
  if (!formula || formula.length > 1000) return undefined
  return /DISPIMG\(\s*"([^"]{1,200})"/i.exec(formula)?.[1]
}
