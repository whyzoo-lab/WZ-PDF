import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

// Two dialogs were still in English in the Korean app.
vi.mock('../../i18n', async load => {
  const { ko } = await import('../../i18n/ko')
  return { ...await load<object>(), t: (k: keyof typeof ko, v: Record<string, unknown> = {}) => String(ko[k]).replace(/\{(\w+)\}/g, (_, n) => String(v[n])) }
})

describe('dialogs of the edit rail', () => {
  it('the watermark one speaks the app’s language', async () => {
    const { WatermarkConfig } = await import('./WatermarkConfig')
    const { container } = render(<WatermarkConfig onConfirm={() => {}} onCancel={() => {}} />)
    expect(container.textContent).toContain('워터마크')
    expect(container.textContent!.replace(/pt/g, '')).not.toMatch(/[A-Za-z]{2,}/)
  })

  it('the signature one too', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {} } as never)
    const { SignaturePad } = await import('./SignaturePad')
    const { container } = render(<SignaturePad onConfirm={() => {}} onCancel={() => {}} />)
    expect(container.textContent).toContain('서명')
    expect(container.textContent).not.toMatch(/[A-Za-z]{2,}/)
  })
})
