import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ViewerDoc } from '../types/viewerDoc'
import type { Annotation } from '../types/annotation'

const draw = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./annotationCanvas', () => ({ drawAnnotations: draw }))
const { buildImagesExport } = await import('./imageExporter')

const render = vi.fn<(p: object) => { promise: Promise<void> }>(() => ({ promise: Promise.resolve() }))
const doc = {
  numPages: 2,
  getPage: async () => ({ getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 50 * scale }), render }),
} as unknown as ViewerDoc

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['png'])))
})

describe('buildImagesExport', () => {
  // The pictures used to come out without the stamps on the page.
  it('draws the stamps and comments of each page, at the scale of the picture', async () => {
    const marks = [{ id: 's', type: 'stamp', page: 2 }] as unknown as Annotation[]
    const out = await buildImagesExport(doc, 2, 'plan.pdf', marks)
    expect(out.filename).toBe('plan_images.zip')
    expect(draw.mock.calls.map(c => (c as unknown[]).slice(1))).toEqual([
      [marks, 1, 2, { comments: true }], [marks, 2, 2, { comments: true }],
    ])
  })

  it('draws the page as printed, so filled-in form fields are on it', async () => {
    await buildImagesExport(doc, 1, 'form.pdf', [])
    expect(render.mock.calls[0][0]).toMatchObject({ intent: 'print' })
  })
})
