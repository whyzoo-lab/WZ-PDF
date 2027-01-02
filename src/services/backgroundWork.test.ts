import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LINGER_MS, holdFullSpeed } from './backgroundWork'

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

describe('holdFullSpeed', () => {
  it('asks for full speed once, and gives it back a little after the last job ends', () => {
    const a = holdFullSpeed()
    const b = holdFullSpeed()
    expect(set.mock.calls).toEqual([[true]])
    a()
    vi.advanceTimersByTime(LINGER_MS * 2)
    expect(set.mock.calls).toEqual([[true]])
    b()
    expect(set.mock.calls).toEqual([[true]])
    vi.advanceTimersByTime(LINGER_MS)
    expect(set.mock.calls).toEqual([[true], [false]])
  })

  it('does not drop in between when the next job starts right after', () => {
    holdFullSpeed()()
    vi.advanceTimersByTime(LINGER_MS / 2)
    const next = holdFullSpeed()
    vi.advanceTimersByTime(LINGER_MS * 2)
    expect(set.mock.calls).toEqual([[true]])
    next()
    vi.advanceTimersByTime(LINGER_MS)
    expect(set.mock.calls).toEqual([[true], [false]])
  })

  it('counts a job released twice once', () => {
    const a = holdFullSpeed()
    const b = holdFullSpeed()
    a(); a()
    vi.advanceTimersByTime(LINGER_MS * 2)
    expect(set.mock.calls).toEqual([[true]])
    b()
  })

  it('does nothing in the web build', () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    expect(() => holdFullSpeed()()).not.toThrow()
  })
})
