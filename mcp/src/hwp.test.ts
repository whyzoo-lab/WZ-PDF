import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findAppExecutable, pdfNameFor, runApp } from './hwp.js'

/**
 * The parts that can be wrong without anything crashing: which executable gets
 * picked, and what the output is called.
 */
describe('locating the desktop app', () => {
  const original = process.env.WZPDF_APP
  afterEach(() => {
    if (original === undefined) delete process.env.WZPDF_APP
    else process.env.WZPDF_APP = original
  })

  it('finds the app two levels up, where the installer puts the server', () => {
    // Shipped layout: <install>/resources/mcp/ holds the server.
    const serverDir = resolve('C:/Program Files/WZ PDF/resources/mcp')
    const app = resolve('C:/Program Files/WZ PDF/WZ PDF.exe')
    delete process.env.WZPDF_APP

    expect(findAppExecutable(serverDir, p => resolve(p) === app)).toBe(app)
  })

  it('prefers WZPDF_APP over any guess', () => {
    process.env.WZPDF_APP = 'D:/custom/WZ PDF.exe'
    // Everything exists, so only the override's precedence is being tested.
    expect(findAppExecutable('C:/anywhere', () => true)).toBe('D:/custom/WZ PDF.exe')
  })

  it('rejects a WZPDF_APP that does not exist rather than falling back', () => {
    // Falling back would convert with a different build than the user asked for.
    process.env.WZPDF_APP = 'D:/missing/WZ PDF.exe'
    expect(() => findAppExecutable('C:/anywhere', () => false)).toThrow(/WZPDF_APP/)
  })

  it('explains what to do when the app is nowhere to be found', () => {
    delete process.env.WZPDF_APP
    expect(() => findAppExecutable('C:/anywhere', () => false))
      .toThrow(/Install WZ Reader, or set WZPDF_APP/)
  })
})

describe('output naming', () => {
  it('swaps the extension for .pdf', () => {
    expect(pdfNameFor('C:/docs/report.hwp')).toBe('report.pdf')
    expect(pdfNameFor('C:/docs/report.hwpx')).toBe('report.pdf')
  })

  it('keeps dots that are part of the name', () => {
    expect(pdfNameFor('C:/docs/v1.2.계획서.hwp')).toBe('v1.2.계획서.pdf')
  })

  it('handles Korean names', () => {
    expect(pdfNameFor('C:/docs/과업지시서.hwpx')).toBe('과업지시서.pdf')
  })
})

describe('runApp', () => {
  // On a busy computer the app needs ten seconds and more to disappear after
  // its work is done; the server used to sit those out.
  const app = (body: string) => ['-e', body]
  it('answers when the app reports its result, not when the process is gone', async () => {
    const started = Date.now()
    const run = await runApp(process.execPath, app(
      "process.stdout.write('converted'); process.stderr.write('note'); setTimeout(() => require('fs').writeFileSync(process.env.WZ_READER_STATUS, '3'), 100); setTimeout(() => {}, 6000)"))
    expect(run).toEqual({ code: 3, stdout: 'converted', stderr: 'note' })
    expect(Date.now() - started).toBeLessThan(4000)
  })

  it('still goes by the process when it ends without a report', async () => {
    const run = await runApp(process.execPath, app("process.stderr.write('crashed'); process.exit(5)"))
    expect(run).toEqual({ code: 5, stdout: '', stderr: 'crashed' })
  })
})
