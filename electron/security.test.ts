import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  printPageOptions,
  DOCUMENT_EXTENSIONS,
  hasSupportedDocumentSignature,
  isImageDocumentPath,
  isAllowedDocumentPath,
  isTextDocumentPath,
  isNonPublicIp,
  isTrustedRendererUrl,
  parseHttpUrl,
  resolveAppAssetPath,
} from './security.ts'

describe('Electron security helpers', () => {
  it('only trusts the exact renderer origins', () => {
    expect(isTrustedRendererUrl('app://bundle/app.html')).toBe(true)
    expect(isTrustedRendererUrl('app://attacker/app.html')).toBe(false)
    expect(isTrustedRendererUrl('app://bundle:1234/app.html')).toBe(false)
    const dev = { devServer: true }
    expect(isTrustedRendererUrl('http://localhost:5173/app.html', dev)).toBe(true)
    expect(isTrustedRendererUrl('http://localhost:5173.evil.test/app.html', dev)).toBe(false)
    expect(isTrustedRendererUrl('https://localhost:5173/app.html', dev)).toBe(false)
    expect(isTrustedRendererUrl('http://user@localhost:5173/app.html', dev)).toBe(false)
  })

  it('does not trust the dev server in a packaged build', () => {
    // Any process on the machine can listen on localhost:5173 — on a shared
    // Windows host, another user's. A document link that navigated the window
    // there got the preload, and with it every IPC handler.
    expect(isTrustedRendererUrl('http://localhost:5173/app.html')).toBe(false)
    expect(isTrustedRendererUrl('http://localhost:5173/app.html', { devServer: false })).toBe(false)
    expect(isTrustedRendererUrl('app://bundle/app.html', { devServer: false })).toBe(true)
  })

  it('keeps app protocol paths inside dist', () => {
    const root = path.resolve('dist')
    expect(resolveAppAssetPath(root, 'app://bundle/assets/app.js')).toBe(path.join(root, 'assets', 'app.js'))
    // URL parsing collapses encoded dot segments, but the result stays in dist.
    expect(resolveAppAssetPath(root, 'app://bundle/%2e%2e/secret.txt')).toBe(path.join(root, 'secret.txt'))
    expect(resolveAppAssetPath(root, 'app://bundle/%5c..%5csecret.txt')).toBeNull()
    expect(resolveAppAssetPath(root, 'app://other/assets/app.js')).toBeNull()
  })

  it('rejects unsafe URL forms', () => {
    expect(() => parseHttpUrl('file:///tmp/a.pdf')).toThrow(/http/)
    expect(() => parseHttpUrl('https://user:pass@example.com/a.pdf')).toThrow(/credentials/)
  })

  it('classifies private and public IP addresses', () => {
    for (const address of ['127.0.0.1', '10.0.0.1', '169.254.1.2', '172.16.0.1', '192.168.1.1', '::1', 'fc00::1']) {
      expect(isNonPublicIp(address), address).toBe(true)
    }
    expect(isNonPublicIp('8.8.8.8')).toBe(false)
    expect(isNonPublicIp('2606:4700:4700::1111')).toBe(false)
  })

  it('recognizes only supported document signatures', () => {
    expect(hasSupportedDocumentSignature(Uint8Array.from([0x25, 0x50, 0x44, 0x46]))).toBe(true)
    expect(hasSupportedDocumentSignature(Uint8Array.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
    expect(hasSupportedDocumentSignature(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)
    expect(hasSupportedDocumentSignature(Uint8Array.from([0xff, 0xd8, 0xff]))).toBe(true)
    expect(hasSupportedDocumentSignature(Uint8Array.from([0x3c, 0x68, 0x74, 0x6d, 0x6c]))).toBe(false)
    // RIFF alone is also .wav/.avi — the WEBP tag at byte 8 is what decides.
    const riff = (tag: string) => Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, ...[...tag].map(c => c.charCodeAt(0))])
    expect(hasSupportedDocumentSignature(riff('WEBP'))).toBe(true)
    expect(hasSupportedDocumentSignature(riff('WAVE'))).toBe(false)
    // HEIC is an ISO media file: 'ftyp' at byte 4, then its brands. An MP4
    // has the same box, so only image brands count.
    const ftyp = (...brands: string[]) => Uint8Array.from([0, 0, 0, 8 + 4 * brands.length + 4,
      ...[...'ftyp'].map(c => c.charCodeAt(0)), ...[...brands[0]].map(c => c.charCodeAt(0)), 0, 0, 0, 0,
      ...brands.slice(1).flatMap(b => [...b].map(c => c.charCodeAt(0)))])
    expect(hasSupportedDocumentSignature(ftyp('heic', 'mif1', 'heic'))).toBe(true)
    expect(hasSupportedDocumentSignature(ftyp('mif1', 'mif1', 'heix'))).toBe(true)
    expect(hasSupportedDocumentSignature(ftyp('isom', 'isom', 'mp41'))).toBe(false)
    expect(hasSupportedDocumentSignature(ftyp('avif', 'mif1', 'avif'))).toBe(false)
  })

  it('accepts every format the app can open, and nothing else', () => {
    for (const ext of ['pdf', 'hwp', 'hwpx', 'eml', 'md', 'markdown', 'png', 'jpg', 'webp', 'heic', 'heif',
      'docx', 'pptx', 'xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'psv']) {
      expect(isAllowedDocumentPath(`c:/docs/file.${ext}`), ext).toBe(true)
    }
    expect(isAllowedDocumentPath('c:/docs/file.exe')).toBe(false)
    expect(isAllowedDocumentPath('c:/docs/noextension')).toBe(false)
    // A double extension must be judged by the last one.
    expect(isAllowedDocumentPath('c:/docs/payload.pdf.exe')).toBe(false)
  })

  it('gathers HEIC photos from a folder like any other picture', () => {
    expect(isImageDocumentPath('c:/photos/img_0001.heic')).toBe(true)
    expect(isImageDocumentPath('c:/photos/burst.heif')).toBe(true)
    expect(isImageDocumentPath('c:/photos/clip.mov')).toBe(false)
  })

  it('exempts only the text formats from the signature check', () => {
    expect(isTextDocumentPath('a.md')).toBe(true)
    expect(isTextDocumentPath('a.eml')).toBe(true)
    expect(isTextDocumentPath('a.csv')).toBe(true)
    expect(isTextDocumentPath('a.tsv')).toBe(true)
    expect(isTextDocumentPath('a.psv')).toBe(true)
    // Binary formats must still prove themselves by signature.
    expect(isTextDocumentPath('a.pdf')).toBe(false)
    expect(isTextDocumentPath('a.png')).toBe(false)
    expect(isTextDocumentPath('a.docx')).toBe(false)
    expect(isTextDocumentPath('a.xls')).toBe(false)
  })

  /**
   * The installer's associations and the runtime allowlist are two lists that
   * must agree. When they drifted, associating .md by hand opened the app to an
   * empty window — the OS launched it, and the runtime then ignored the path.
   */
  it('registers only extensions the runtime will actually open', () => {
    const config = fs.readFileSync(path.resolve('electron-builder.json5'), 'utf8')
    const associations = [...config.matchAll(/"ext":\s*"([^"]+)"/g)].map(m => m[1])

    expect(associations.length).toBeGreaterThan(0)
    for (const ext of associations) {
      expect(DOCUMENT_EXTENSIONS, `installer registers .${ext}`).toContain(ext)
    }
  })
})

describe('print-page options from the renderer', () => {
  it('keeps the orientation and well-formed 0-based runs', () => {
    expect(printPageOptions({ landscape: false, pageRanges: [{ from: 0, to: 2 }, { from: 4, to: 4 }] }))
      .toEqual({ landscape: false, pageRanges: [{ from: 0, to: 2 }, { from: 4, to: 4 }] })
  })
  it('prints everything, portrait, when the input is not what it should be', () => {
    expect(printPageOptions(null)).toEqual({ landscape: false })
    expect(printPageOptions({ landscape: 'yes', pageRanges: [{ from: -1, to: 2 }] })).toEqual({ landscape: false })
    expect(printPageOptions({ landscape: true, pageRanges: [{ from: 3, to: 1 }] })).toEqual({ landscape: true })
    expect(printPageOptions({ pageRanges: [{ from: 0.5, to: 1 }], silent: true, deviceName: 'x' })).toEqual({ landscape: false })
  })
})
