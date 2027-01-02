/** Text helpers shared by the document readers and the HTML they generate. */

/** Escape for HTML text and double-quoted attributes. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** From here on a CP949 file is decoded through a table of our own. */
export const CP949_TABLE_BYTES = 1024 * 1024

/**
 * CP949 by a table made from the browser's own decoder, one character at a
 * time. Chromium decodes this encoding slowly: 77 MB took 1,457 ms, this 293.
 * Null when the bytes hold anything the table does not, for the browser to
 * decide on.
 */
function decodeCp949(bytes: Uint8Array): string | null {
  const table = new Uint16Array(0x10000)
  const decoder = new TextDecoder('euc-kr')
  const pair = new Uint8Array(2)
  for (let hi = 0x81; hi < 0xff; hi++) {
    for (let lo = 0x41; lo < 0xff; lo++) {
      pair[0] = hi
      pair[1] = lo
      const s = decoder.decode(pair)
      if (s.length === 1 && s !== '\uFFFD') table[hi << 8 | lo] = s.charCodeAt(0)
    }
  }
  const units = new Uint16Array(bytes.length)
  let n = 0
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b < 0x80) { units[n++] = b; continue }
    const unit = ++i < bytes.length ? table[b << 8 | bytes[i]] : 0
    if (unit === 0) return null
    units[n++] = unit
  }
  return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(units.subarray(0, n))
}

/**
 * Strict UTF-8, else CP949: Korean notes and Excel's CSVs are still often
 * CP949 without a BOM, so a strict decode that throws is how they are noticed.
 */
export function decodeText(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return (bytes.byteLength > CP949_TABLE_BYTES ? decodeCp949(new Uint8Array(bytes)) : null)
      ?? new TextDecoder('euc-kr').decode(bytes)
  }
}

/** Base64 in fixed-size chunks; one `String.fromCharCode(...bytes)` on a
 *  multi-megabyte file overflows the argument limit and throws. */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/** A CSS value as the parser reads it: `\75 rl(` is `url(`. */
export function unescapeCss(value: string): string {
  return value
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
      const cp = parseInt(hex, 16)
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '�'
    })
    .replace(/\\([^\n])/g, '$1')
}
