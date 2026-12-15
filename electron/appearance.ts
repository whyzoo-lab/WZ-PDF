// Theme and reading colours (src/hooks/useAppearance.ts), kept in
// userData/appearance.json, and the window-button colours that go with the
// theme. The renderer reads them through IPC because localStorage freezes the
// packaged app on first access.

import fs from 'fs'
import path from 'path'

export interface StoredAppearance { theme: 'light' | 'dark' | 'system'; reading: 'normal' | 'sepia' | 'night' }

export function parseStoredAppearance(v: unknown): StoredAppearance {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  return {
    theme: o.theme === 'dark' || o.theme === 'system' ? o.theme : 'light',
    reading: o.reading === 'sepia' || o.reading === 'night' ? o.reading : 'normal',
  }
}

export function readAppearance(userData: string): StoredAppearance {
  try {
    return parseStoredAppearance(JSON.parse(fs.readFileSync(path.join(userData, 'appearance.json'), 'utf8')))
  } catch {
    return parseStoredAppearance(null)
  }
}

export function writeAppearance(userData: string, value: unknown): StoredAppearance {
  const clean = parseStoredAppearance(value)
  fs.writeFileSync(path.join(userData, 'appearance.json'), JSON.stringify(clean))
  return clean
}

function darken(hex: string, dim: number): string {
  const k = 1 - dim
  return '#' + [1, 3, 5].map(i => Math.round(parseInt(hex.slice(i, i + 2), 16) * k).toString(16).padStart(2, '0')).join('')
}

/**
 * The title bar's colour (--wz-canvas) and the window buttons' symbols, per
 * theme. `dim` is how dark a dialog's backdrop makes the window (black at
 * that opacity): the backdrop is page content and cannot cover the buttons,
 * which Windows draws, so they are darkened to match — left alone they sat
 * bright on top of a dimmed window.
 */
export function titleBarColors(dark: boolean, dim = 0): { color: string; symbolColor: string } {
  const d = Number.isFinite(dim) ? Math.min(1, Math.max(0, dim)) : 0
  const base = dark ? { color: '#2a2c31', symbolColor: '#e5e7eb' } : { color: '#e6e7ea', symbolColor: '#374151' }
  return d === 0 ? base : { color: darken(base.color, d), symbolColor: darken(base.symbolColor, d) }
}
