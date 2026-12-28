import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { STATUS_ENV, reportExit } from './cliStatus'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wz-status-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

/** A stream whose earlier output is still on its way until `flush`. */
function slowStream() {
  let flushed: (() => void) | null = null
  return { write: (_: string, done: () => void) => { flushed = done; return true }, flush: () => flushed?.() }
}

describe('reportExit', () => {
  it('writes the exit code once the output has gone out, and not before', async () => {
    const file = path.join(dir, 'status'), out = slowStream(), err = slowStream()
    const done = reportExit(1, { [STATUS_ENV]: file }, [out, err])
    out.flush()
    await new Promise(r => setTimeout(r, 30))
    expect(fs.readdirSync(dir)).toEqual([])
    err.flush()
    await done
    expect(fs.readFileSync(file, 'utf8')).toBe('1')
    expect(fs.readdirSync(dir)).toEqual(['status'])        // no half-written file beside it
  })

  it('does nothing when nobody asked, and never fails the conversion', async () => {
    await reportExit(0, {}, [])
    await expect(reportExit(0, { [STATUS_ENV]: path.join(dir, 'gone', 'status') }, [])).resolves.toBeUndefined()
  })

  it('does not wait for ever on output nobody reads', async () => {
    const file = path.join(dir, 'status')
    await reportExit(0, { [STATUS_ENV]: file }, [slowStream()], 40)
    expect(fs.readFileSync(file, 'utf8')).toBe('0')
  })
})
