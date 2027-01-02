import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useFullSpeed } from './useFullSpeed'
import { LINGER_MS } from '../services/backgroundWork'

const set = vi.fn<(on: boolean) => Promise<void>>(async () => undefined)

beforeEach(() => {
  vi.useFakeTimers()
  set.mockClear()
  ;(window as unknown as { electronAPI: unknown }).electronAPI = { setBackgroundWork: set }
})
afterEach(() => {
  vi.runAllTimers()
  vi.useRealTimers()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

it('holds full speed while there is work, and only then', () => {
  const { rerender } = renderHook(({ busy }) => useFullSpeed(busy), { initialProps: { busy: false } })
  expect(set).not.toHaveBeenCalled()
  rerender({ busy: true })
  rerender({ busy: true })
  expect(set.mock.calls).toEqual([[true]])
  rerender({ busy: false })
  vi.advanceTimersByTime(LINGER_MS)
  expect(set.mock.calls).toEqual([[true], [false]])
})

it('gives it back when the window content goes away mid-work', () => {
  const { unmount } = renderHook(() => useFullSpeed(true))
  unmount()
  vi.advanceTimersByTime(LINGER_MS)
  expect(set.mock.calls).toEqual([[true], [false]])
})
