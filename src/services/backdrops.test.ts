// @vitest-environment node
//
// Windows draws the window buttons over the page, so a dialog's backdrop
// cannot darken them: services/titleBarDim does, by the opacity the backdrop
// names in data-wz-dim. One without it leaves the buttons bright on top.

import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.tsx') && !e.name.includes('.test.') ? [join(dir, e.name)] : [])

describe('backdrops over the window', () => {
  it('each name their own darkness for the window buttons', () => {
    const wrong: string[] = []
    let seen = 0
    for (const file of files('src')) {
      for (const [tag] of readFileSync(file, 'utf8').matchAll(/<div\b(?:(?!<div\b)[\s\S])*?className="[^"]*\bfixed inset-0\b[^"]*"/g)) {
        const shade = /bg-black\/(\d+)/.exec(tag)
        if (!shade) continue
        seen++
        if (!tag.includes(`data-wz-dim="${Number(shade[1]) / 100}"`)) wrong.push(file)
      }
    }
    expect(seen).toBeGreaterThan(10)
    expect(wrong).toEqual([])
  })
})
