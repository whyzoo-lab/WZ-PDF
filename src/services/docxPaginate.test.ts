import { afterEach, describe, expect, it, vi } from 'vitest'
import { paginateDocx } from './docxPaginate'

// jsdom lays nothing out, so heights come from data-h: blocks stack from the
// top of their page, header first, article after article.
function layOut() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const box = (top: number, h: number) => ({ top, bottom: top + h, height: h, width: 100, left: 0, right: 100, x: 0, y: top, toJSON() {} }) as DOMRect
    const page = this.closest('section')
    if (!page) return box(0, 0)
    const leaves = [...page.querySelectorAll<HTMLElement>('[data-h]')]
    const h = (e: HTMLElement) => Number(e.dataset.h)
    if (this === page) return box(0, Math.max(100, leaves.reduce((s, e) => s + h(e), 0)))
    const at = leaves.indexOf(this)
    return at < 0 ? box(0, 0) : box(leaves.slice(0, at).reduce((s, e) => s + h(e), 0), h(this))
  })
}
const doc = (html: string) => {
  const w = document.createElement('div')
  w.innerHTML = html
  document.body.appendChild(w)
  return w
}
const page = (...articles: string[]) => `<section style="min-height:100px;width:100px;padding-bottom:0px">${articles.map(a => `<article>${a}</article>`).join('')}</section>`
const p = (name: string, h: number) => `<p data-h="${h}">${name}</p>`
const read = (w: HTMLElement) => [...w.querySelectorAll('section')].map(s => [...s.querySelectorAll('article')].map(a => a.textContent))

afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

describe('paginateDocx', () => {
  it('moves what overflows the paper to a new page', () => {
    layOut()
    const w = doc(page(p('a', 60) + p('b', 60) + p('c', 60)))
    paginateDocx(w)
    expect(read(w)).toEqual([['a'], ['b'], ['c']])
  })

  // A continuous section break puts two articles on one page; only the first
  // used to be measured, and the second ran off the paper.
  it('measures every section of a page that holds several', () => {
    layOut()
    const w = doc(page(p('a', 60), p('b', 30) + p('c', 30) + p('d', 30)))
    paginateDocx(w)
    expect(read(w)).toEqual([['a', 'b'], ['cd']])
  })

  it('takes the later sections along when an earlier one overflows', () => {
    layOut()
    const w = doc(page(p('a', 60) + p('b', 60), p('c', 20)))
    paginateDocx(w)
    expect(read(w)).toEqual([['a'], ['b', 'c']])
  })

  it('moves a whole later section when none of it fits', () => {
    layOut()
    const w = doc(page(p('a', 90), p('b', 50)))
    paginateDocx(w)
    expect(read(w)).toEqual([['a'], ['b']])
  })

  it('leaves a single block taller than the paper alone', () => {
    layOut()
    const w = doc(page(p('a', 300)))
    paginateDocx(w)
    expect(read(w)).toEqual([['a']])
  })
})
