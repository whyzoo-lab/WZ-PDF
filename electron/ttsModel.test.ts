// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '' } }))
const { MODEL_FILES } = await import('./ttsModel.ts')

describe('the voice model table', () => {
  it('checks every file by the SHA-256 of its content', () => {
    for (const f of MODEL_FILES) expect(f.sha256, f.path).toMatch(/^[0-9a-f]{64}$/)
  })

  // Hugging Face's plain `oid` for an LFS file is the git blob id of its
  // pointer, not of the weights. Checked against that, every download of the
  // weights failed (1.18.0 to 1.29.12). This is that pointer id for one file.
  it('never holds an LFS pointer id where a content hash belongs', () => {
    const predictor = MODEL_FILES.find(f => f.path === 'onnx/duration_predictor.onnx')
    expect(predictor?.sha256).toBe('c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db')
    expect(JSON.stringify(MODEL_FILES)).not.toContain('3dc0f3ca70185b0ecb20ee812832fa8fd87d5f77')
  })
})
