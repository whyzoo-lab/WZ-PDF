// CSV / TSV / PSV text → rows of cells, every value as written.
//
// hucre's parser builds each cell by adding one character at a time: 1.9 s of
// a million-row file's opening. This one finds where a cell ends and takes it
// in one slice. It gives the same rows for the same text, broken quoting
// included; csvRows.test.ts holds it to that on random text.

import { detectDelimiter } from 'hucre/csv'

const QUOTE = 34, LF = 10, CR = 13

export function csvRows(source: string, delimiter?: string): string[][] {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const len = text.length
  if (len === 0) return []
  const delim = (delimiter ?? detectDelimiter(text)).charCodeAt(0)
  const rows: string[][] = []
  let row: string[] = []
  let i = 0
  // Whether the text ended on a cell not yet taken: after a delimiter an empty
  // last cell counts, after a line break it does not.
  let open = false

  while (i < len) {
    let cell: string
    let c = text.charCodeAt(i)
    if (c !== QUOTE) {
      const from = i
      while (c !== delim && c !== LF && c !== CR && ++i < len) c = text.charCodeAt(i)
      cell = text.slice(from, i)
    } else {
      cell = ''
      // A quote opens a quoted stretch only while the cell is still empty;
      // later ones outside such a stretch are ordinary characters.
      while (i < len) {
        c = text.charCodeAt(i)
        if (c === QUOTE && cell === '') {
          i++
          for (;;) {
            const end = text.indexOf('"', i)
            if (end < 0) { cell += text.slice(i); i = len; break }
            cell += text.slice(i, end)
            i = end + 1
            if (text.charCodeAt(i) !== QUOTE) break
            cell += '"'
            i++
          }
          continue
        }
        if (c === delim || c === LF || c === CR) break
        const from = i
        while (++i < len) {
          c = text.charCodeAt(i)
          if (c === delim || c === LF || c === CR) break
        }
        cell += text.slice(from, i)
      }
    }
    row.push(cell)
    open = false
    if (i >= len) break
    if (text.charCodeAt(i) === delim) { i++; open = true; continue }
    i += text.charCodeAt(i) === CR && text.charCodeAt(i + 1) === LF ? 2 : 1
    rows.push(row)
    row = []
  }
  if (open) row.push('')
  if (row.length > 0) rows.push(row)
  return rows
}
