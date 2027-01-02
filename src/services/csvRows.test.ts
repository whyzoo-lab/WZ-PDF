import { describe, expect, it } from 'vitest'
import { parseCsv } from 'hucre/csv'
import { csvRows } from './csvRows'

const hucre = (text: string, delimiter?: string) => parseCsv(text, { typeInference: false, delimiter })

describe('csvRows', () => {
  it('splits rows and cells, keeping every value as written', () => {
    expect(csvRows('이름,금액\r\n홍길동,007\n,\n')).toEqual([['이름', '금액'], ['홍길동', '007'], ['', '']])
  })

  it('reads quoted cells: delimiters, line breaks and doubled quotes inside', () => {
    expect(csvRows('a,"1,000","두 줄\n글","그는 ""네"" 했다"\n')).toEqual([['a', '1,000', '두 줄\n글', '그는 "네" 했다']])
  })

  it('leaves a byte-order mark out of the first cell', () => {
    expect(csvRows('\uFEFFa,b')).toEqual([['a', 'b']])
    expect(csvRows('\uFEFF')).toEqual([])
  })

  // The library it replaces is the reference: same answer for any text, broken
  // quoting included.
  it('answers as the library does for random text', () => {
    let seed = 7
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }
    const parts = ['a', '가나', '"', '"', '""', ',', ',', ';', '\t', '|', '\n', '\r\n', '\r', ' ', '1.5', 'long text over thirteen characters']
    for (let n = 0; n < 20_000; n++) {
      const text = Array.from({ length: next(14) }, () => parts[next(parts.length)]).join('')
      for (const delimiter of [undefined, '\t', '|']) {
        const mine = csvRows(text, delimiter)
        const theirs = hucre(text, delimiter)
        if (JSON.stringify(mine) !== JSON.stringify(theirs)) expect({ text, delimiter, rows: mine }).toEqual({ text, delimiter, rows: theirs })
      }
    }
  })
})
