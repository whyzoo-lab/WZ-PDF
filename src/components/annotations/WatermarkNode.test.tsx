import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { WatermarkAnnotation } from '../../types/annotation'
import { PDF_RENDER_SCALE } from '../../utils/constants'

const props = vi.hoisted(() => ({ last: {} as Record<string, number | string> }))
vi.mock('react-konva', () => ({ Text: (p: Record<string, number | string>) => { props.last = p; return null } }))
const { WatermarkNode } = await import('./WatermarkNode')

const mark = (text: string, fontSize: number) => ({
  id: 'w', type: 'watermark', page: 1, x: 0, y: 0, width: 0, height: 0,
  rotation: -45, text, fontSize, opacity: 0.3, color: '#888888', allPages: true,
}) as WatermarkAnnotation

describe('WatermarkNode', () => {
  // The saved PDF and print draw it at `fontSize` points; the screen drew
  // two thirds of that.
  it.each([0.5, 1, 2])('is as large against the page as in the saved file, at zoom %s', zoom => {
    const scale = PDF_RENDER_SCALE * zoom
    render(<WatermarkNode annotation={mark('대외비', 48)} effectiveZoom={scale} stageWidth={600 * scale} stageHeight={800 * scale} />)
    expect(Number(props.last.fontSize) / scale).toBeCloseTo(48)
  })

  it('keeps a long text on one line, centred on the page, as the saved file does', () => {
    render(<WatermarkNode annotation={mark('CONFIDENTIAL DOCUMENT', 120)} effectiveZoom={1.5} stageWidth={900} stageHeight={1200} />)
    expect(props.last.wrap).toBe('none')
    // Wide enough that Konva does not cut the line off, and turned about its middle.
    expect(Number(props.last.width)).toBeGreaterThan(21 * 120 * 1.5)
    expect(props.last.offsetX).toBe(Number(props.last.width) / 2)
    expect(props.last.x).toBe(450)
  })
})
