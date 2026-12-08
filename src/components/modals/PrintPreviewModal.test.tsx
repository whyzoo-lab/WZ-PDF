import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { PrintPreviewModal } from './PrintPreviewModal'

const pages = ['blob:1', 'blob:2', 'blob:3', 'blob:4', 'blob:5']

describe('choosing pages in the print preview', () => {
  const setup = () => {
    const onConfirm = vi.fn()
    render(<PrintPreviewModal pages={pages} onConfirm={onConfirm} onCancel={vi.fn()} />)
    const field = screen.getByPlaceholderText(/1-3, 5/)
    const print = screen.getByRole('button', { name: /^(인쇄|Print)$/ })
    return { onConfirm, field, print }
  }

  it('prints every page by default', () => {
    const { onConfirm, print } = setup()
    fireEvent.click(print)
    expect(onConfirm).toHaveBeenCalledWith(undefined)
  })

  it('prints the pages typed', () => {
    const { onConfirm, field, print } = setup()
    fireEvent.change(field, { target: { value: '2-3, 5' } })
    fireEvent.click(print)
    expect(onConfirm).toHaveBeenCalledWith([2, 3, 5])
  })

  it('says so, and prints nothing, for a page the document does not have', () => {
    // The reported case: page 7 of a five-page document.
    const { onConfirm, field, print } = setup()
    fireEvent.change(field, { target: { value: '7' } })
    expect(screen.getByRole('alert').textContent).toMatch(/5/)
    expect(print).toHaveProperty('disabled', true)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
