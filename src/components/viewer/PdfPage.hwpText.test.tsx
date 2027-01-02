// A HWP page is drawn before its text is read: the reading takes the main
// thread, and the reader is waiting for the page.
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { PdfPage } from './PdfPage'
import type { ViewerDoc } from '../../types/viewerDoc'
import type { PageData } from '../../services/pageRender'

const page = vi.hoisted(() => ({ data: null as unknown }))
vi.mock('../../hooks/usePdfPage', () => ({
  usePdfPage: () => ({ pageData: page.data as PageData | null, isLoading: !page.data }),
}))
vi.mock('react-konva', () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return { Stage: Box, Layer: Box, Image: () => null, Line: () => null, Rect: () => null }
})

const getPageText = vi.fn(async () => [{ text: '공고문', x: 10, y: 10, width: 60, height: 12 }])
const props = {
  pdfDoc: { getPageText } as unknown as ViewerDoc,
  kind: 'hwp' as const, pageNumber: 1, zoom: 1, annotations: [], selectedId: null, activeMode: null,
  pendingStamp: null, pendingSignature: null,
  onAnnotationSelect: vi.fn(), onAnnotationUpdate: vi.fn(), onAnnotationAdd: vi.fn(),
}

beforeEach(() => { vi.useFakeTimers(); getPageText.mockClear(); page.data = null })
afterEach(() => vi.useRealTimers())

describe('HWP page text', () => {
  it('is read only once the page is drawn, and then shown', async () => {
    const { container, rerender } = render(<PdfPage {...props} />)
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(getPageText).not.toHaveBeenCalled()

    page.data = { canvas: document.createElement('canvas'), width: 600, height: 800 }
    rerender(<PdfPage {...props} zoom={1.1} />)
    expect(getPageText).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(getPageText).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.wz-ocr-span')?.textContent).toContain('공고문')
  })
})
