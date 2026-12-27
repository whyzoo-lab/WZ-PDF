import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Picture } from '../../services/imageEditRuntime'
import { startEdit, turnBy } from '../../services/imageEdit'
import { t } from '../../i18n'

const runtime = vi.hoisted(() => ({
  decodePicture: vi.fn(), encodeResized: vi.fn(), applyEdit: vi.fn(), release: vi.fn(), checkLimits: vi.fn(),
}))
vi.mock('../../services/imageEditRuntime', () => runtime)
const files = vi.hoisted(() => ({ pickSaveTarget: vi.fn(), saveBlobTo: vi.fn() }))
vi.mock('../../utils/download', () => files)

import { ResizeDialog } from './ResizeDialog'
import { CropDialog } from './CropDialog'

const picture: Picture = {
  entry: { src: 'img1' }, name: 'me.jpg', bytes: 437_043, format: 'jpeg', size: { width: 1086, height: 1448 },
  alpha: false, animated: false, exif: {}, exifBlock: null,
}
const field = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name })

beforeEach(() => {
  vi.clearAllMocks()
  runtime.decodePicture.mockResolvedValue(document.createElement('canvas'))
  runtime.encodeResized.mockResolvedValue(new Uint8Array(2048))
  runtime.checkLimits.mockReturnValue(null)
  files.pickSaveTarget.mockResolvedValue({ kind: 'unsupported' })
  files.saveBlobTo.mockResolvedValue(true)
})

describe('ResizeDialog', () => {
  const width = `${t('resize.width')} (px)`, height = `${t('resize.height')} (px)`

  it('keeps the proportions while linked, and not once unlinked', () => {
    render(<ResizeDialog picture={picture} onSaved={() => {}} onClose={() => {}} />)
    fireEvent.change(field(width), { target: { value: '543' } })
    expect(field(height).value).toBe('724')
    fireEvent.click(screen.getByRole('switch', { name: t('resize.link') }))
    fireEvent.change(field(height), { target: { value: '100' } })
    expect(field(width).value).toBe('543')
  })

  it('takes percent, and shows the measured size of the new file', async () => {
    render(<ResizeDialog picture={picture} onSaved={() => {}} onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText(t('resize.unit')), { target: { value: 'percent' } })
    fireEvent.change(field(`${t('resize.width')} (%)`), { target: { value: '50' } })
    expect(field(`${t('resize.height')} (%)`).value).toBe('50')
    expect(screen.getByText(t('picture.pixels', { w: 543, h: 724 }))).toBeTruthy()
    await waitFor(() => expect(screen.getByText('2 KB')).toBeTruthy())
  })

  it('saves what it measured, under a name that is not the original\'s', async () => {
    const onSaved = vi.fn()
    render(<ResizeDialog picture={picture} onSaved={onSaved} onClose={() => {}} />)
    fireEvent.change(field(width), { target: { value: '543' } })
    await waitFor(() => expect(screen.getByText('2 KB')).toBeTruthy())
    const encoded = runtime.encodeResized.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: t('picture.save2') }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(files.saveBlobTo.mock.calls[0][2]).toBe('me_543x724.jpg')
    expect(runtime.encodeResized.mock.calls.length).toBe(encoded)
  })

  it('writes nothing when the save dialog is cancelled', async () => {
    files.pickSaveTarget.mockResolvedValue({ kind: 'canceled' })
    const onSaved = vi.fn()
    render(<ResizeDialog picture={picture} onSaved={onSaved} onClose={() => {}} />)
    const save = screen.getByRole<HTMLButtonElement>('button', { name: t('picture.save2') })
    await waitFor(() => expect(save.disabled).toBe(false))
    fireEvent.click(save)
    await waitFor(() => expect(files.pickSaveTarget).toHaveBeenCalled())
    expect(files.saveBlobTo).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })
})

describe('CropDialog', () => {
  it('applies the turn that is on screen, and nothing before there is a change', async () => {
    runtime.applyEdit.mockResolvedValue({ entry: { src: 'img2' }, size: { width: 1448, height: 1086 }, bytes: 1 })
    const onApply = vi.fn()
    render(<CropDialog picture={picture} onApply={onApply} onClose={() => {}} />)
    const apply = screen.getByRole<HTMLButtonElement>('button', { name: t('crop.apply') })
    expect(apply.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: t('crop.right') }))
    await waitFor(() => expect(apply.disabled).toBe(false))
    fireEvent.click(apply)
    const edit = turnBy(startEdit(picture.size), picture.size, 90)
    await waitFor(() => expect(onApply).toHaveBeenCalledWith({ entry: { src: 'img2' }, size: { width: 1448, height: 1086 }, edit }))
  })

  it('closes on Escape and keeps its keys from the app', () => {
    const onClose = vi.fn()
    render(<CropDialog picture={picture} onApply={() => {}} onClose={onClose} />)
    const dialog = screen.getByRole('dialog')
    expect(dialog.closest('[data-wz-keys="own"]')).toBeTruthy()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })
})
