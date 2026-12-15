import { afterEach, describe, expect, it, vi } from 'vitest'
import { DIM_ATTR, currentDim, startTitleBar } from './titleBarDim'

const flush = () => new Promise(r => setTimeout(r, 0))

afterEach(() => { document.body.innerHTML = '' })

function backdrop(dim: string): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute(DIM_ATTR, dim)
  document.body.appendChild(el)
  return el
}

describe('currentDim', () => {
  it('is 0 with no dialog open', () => {
    expect(currentDim()).toBe(0)
  })

  it('is the darkest backdrop on screen', () => {
    backdrop('0.2'); backdrop('0.6')
    expect(currentDim()).toBe(0.6)
  })

  it('ignores a value that is not an amount', () => {
    backdrop('dark'); backdrop('7')
    expect(currentDim()).toBe(1)
  })
})

describe('startTitleBar', () => {
  it('darkens the window buttons while a dialog is open, and restores them after', async () => {
    const send = vi.fn()
    const title = startTitleBar(send)
    title.setDark(false)
    expect(send).toHaveBeenLastCalledWith(false, 0)
    const el = backdrop('0.6')
    await flush()
    expect(send).toHaveBeenLastCalledWith(false, 0.6)
    title.setDark(true)
    expect(send).toHaveBeenLastCalledWith(true, 0.6)
    el.remove()
    await flush()
    expect(send).toHaveBeenLastCalledWith(true, 0)
    title.stop()
  })

  it('says nothing when other parts of the page change', async () => {
    const send = vi.fn()
    const title = startTitleBar(send)
    title.setDark(false)
    send.mockClear()
    document.body.appendChild(document.createElement('p'))
    await flush()
    expect(send).not.toHaveBeenCalled()
    title.stop()
  })
})
