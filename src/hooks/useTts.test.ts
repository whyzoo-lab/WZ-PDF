import { describe, it, expect } from 'vitest'
import { previousTarget } from './useTts'

describe('where "back" goes', () => {
  it('re-reads the sentence once it is under way', () => {
    // The reason anyone presses back: they missed what was just said.
    expect(previousTarget(7, 4000)).toBe(7)
  })

  it('steps back when pressed straight away', () => {
    // Pressing again immediately means "no, the one before that".
    expect(previousTarget(7, 200)).toBe(6)
  })

  it('steps back from the very first moment of a sentence', () => {
    expect(previousTarget(7, 0)).toBe(6)
  })

  it('can go before the first sentence, for the caller to clamp', () => {
    // `jumpTo` clamps; keeping that out of here means the rule stays one idea.
    expect(previousTarget(0, 100)).toBe(-1)
  })
})

describe('downloading the voice', () => {
  it('reports a failure and keeps the reason, instead of looking like success', async () => {
    const { renderHook, act } = await import('@testing-library/react')
    const { useTts } = await import('./useTts')
    const api = {
      ttsModelStatus: async () => ({ ready: false, bytesPresent: 0, bytesTotal: 1, dir: '' }),
      ttsDownload: async () => ({ ok: false, error: 'onnx/vocoder.onnx: connect ETIMEDOUT 1.2.3.4:443' }),
      onTtsDownloadProgress: () => () => {},
    }
    ;(window as unknown as { electronAPI: unknown }).electronAPI = api
    try {
      const { result } = renderHook(() => useTts())
      let ok = true
      await act(async () => { ok = await result.current.download() })
      expect(ok).toBe(false)
      expect(result.current.error).toContain('ETIMEDOUT')
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })
})
