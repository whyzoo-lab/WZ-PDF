import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { t } from '../../i18n'
import {
  cropSide, cropTo, dragCrop, editMatrix, flip, isUnchanged, largestCrop, OUTPUT_EXT, outputFormat, startEdit, turnBy, turnedSize,
  type CropHandle, type PictureEdit, type Rect, type Size,
} from '../../services/imageEdit'
import { applyEdit, checkLimits, decodePicture, release, type Picture } from '../../services/imageEditRuntime'
import type { ImageSetEntry } from '../../types/viewerDoc'
import { errorMessage } from '../../utils/errors'
import { NumberField } from './NumberField'
import { PictureDialog, PRIMARY, SECONDARY } from './PictureDialog'

/** Longest side of the picture shown here; the edit itself works on the whole one. */
const PREVIEW_MAX = 1400

const RATIOS: [label: string, ratio: number][] = [
  ['1:1', 1], ['4:3', 4 / 3], ['3:4', 3 / 4], ['3:2', 3 / 2], ['2:3', 2 / 3], ['16:9', 16 / 9], ['9:16', 9 / 16],
]
const ID_PHOTO = 3.5 / 4.5

const HANDLES: [CropHandle, string][] = [
  ['nw', 'left-0 top-0 cursor-nwse-resize'], ['n', 'left-1/2 top-0 cursor-ns-resize'], ['ne', 'left-full top-0 cursor-nesw-resize'],
  ['w', 'left-0 top-1/2 cursor-ew-resize'], ['e', 'left-full top-1/2 cursor-ew-resize'],
  ['sw', 'left-0 top-full cursor-nesw-resize'], ['s', 'left-1/2 top-full cursor-ns-resize'], ['se', 'left-full top-full cursor-nwse-resize'],
]

/** Turn, mirror and crop a picture. Applying puts the result in the document; the file is untouched. */
export function CropDialog({ picture, onApply, onClose }: {
  picture: Picture
  onApply: (result: { entry: ImageSetEntry; size: Size; edit: PictureEdit }) => void
  onClose: () => void
}) {
  const natural = picture.size
  const [edit, setEdit] = useState<PictureEdit>(() => startEdit(natural))
  const [ratio, setRatio] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const problem = checkLimits(natural, { width: 1, height: 1 })
  const bounds = turnedSize(natural, edit.turn)

  const [preview, setPreview] = useState<HTMLCanvasElement | null>(null)
  useEffect(() => {
    let gone = false
    let canvas: HTMLCanvasElement | null = null
    decodePicture(picture, PREVIEW_MAX).then(c => {
      canvas = c
      if (gone) release(c)
      else setPreview(c)
    }, err => { if (!gone) setError(errorMessage(err)) })
    return () => { gone = true; if (canvas) release(canvas) }
  }, [picture])

  const shown = useRef<HTMLCanvasElement>(null)
  const { turn, flipH, flipV } = edit
  useEffect(() => {
    const canvas = shown.current
    if (!canvas || !preview) return
    const small = { width: preview.width, height: preview.height }
    const size = turnedSize(small, turn)
    canvas.width = size.width
    canvas.height = size.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(...editMatrix({ turn, flipH, flipV, crop: { x: 0, y: 0, ...size } }, small))
    ctx.drawImage(preview, 0, 0)
  }, [preview, turn, flipH, flipV])

  // ── Dragging ────────────────────────────────────────────────────────────
  const stage = useRef<HTMLDivElement>(null)
  const drag = useRef<{ handle: CropHandle; from: Rect; x: number; y: number; scale: number } | null>(null)
  const down = (handle: CropHandle) => (e: ReactPointerEvent) => {
    const box = stage.current?.getBoundingClientRect()
    if (busy || e.button !== 0 || !box?.width) return
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { handle, from: edit.crop, x: e.clientX, y: e.clientY, scale: bounds.width / box.width }
  }
  const move = (e: ReactPointerEvent) => {
    const d = drag.current
    if (!d) return
    const next = dragCrop(d.from, d.handle, (e.clientX - d.x) * d.scale, (e.clientY - d.y) * d.scale, bounds, ratio)
    setEdit(v => cropTo(v, next))
  }
  const up = () => { drag.current = null }

  const turnTo = (by: 90 | -90) => { setEdit(e => turnBy(e, natural, by)); setRatio(r => r && 1 / r) }
  const pickRatio = (r: number | null) => {
    setRatio(r)
    if (r) setEdit(e => cropTo(e, largestCrop(turnedSize(natural, e.turn), r)))
  }

  const apply = async () => {
    setBusy(true)
    setError(null)
    try {
      const { entry, size } = await applyEdit(picture, edit)
      onApply({ entry, size, edit })
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const { crop } = edit
  const pct = (v: number, of: number) => `${v / of * 100}%`
  const place = { left: pct(crop.x, bounds.width), top: pct(crop.y, bounds.height), width: pct(crop.width, bounds.width), height: pct(crop.height, bounds.height) }
  const written = outputFormat(picture.format, picture.alpha)
  const tool = 'flex h-9 w-9 items-center justify-center rounded-md bg-white/10 hover:bg-white/20 disabled:opacity-40'
  const chip = (label: string, r: number | null) => {
    const on = r === null ? ratio === null : ratio !== null && Math.abs(ratio - r) < 1e-6
    return (
      <button key={label} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => pickRatio(r)}
        className={`rounded-full px-2.5 py-1 text-xs ${on ? 'bg-blue-600 text-white' : 'bg-white/10 text-gray-200 hover:bg-white/20'}`}>{label}</button>
    )
  }
  const glyph = (d: string) => (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
  )
  const button = (label: string, d: string, run: () => void) => (
    <button type="button" title={label} aria-label={label} disabled={busy} onClick={run} className={tool}>{glyph(d)}</button>
  )

  return (
    <PictureDialog title={t('crop.title')} busy={busy} wide onClose={onClose}>
      <div className="mt-4 flex justify-center rounded-lg bg-black/40 p-4">
        <div ref={stage} className="relative touch-none select-none"
          style={{ width: `min(100%, calc(50vh * ${bounds.width / bounds.height}))`, aspectRatio: `${bounds.width} / ${bounds.height}` }}>
          <canvas ref={shown} aria-hidden className="absolute inset-0 h-full w-full"
            style={{ background: 'repeating-conic-gradient(#d1d5db 0 25%, #fff 0 50%) 0 0 / 16px 16px' }} />
          {preview && (
            <>
              {/* Dims what goes: clipped to the picture, unlike the handles. */}
              <div aria-hidden className="pointer-events-none absolute inset-0 overflow-clip">
                <div className="absolute" style={{ ...place, boxShadow: '0 0 0 9999px rgb(0 0 0 / 0.6)' }} />
              </div>
              <div role="group" tabIndex={0} aria-label={t('crop.area')} onPointerDown={down('move')} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
                onKeyDown={e => {
                  const step = e.shiftKey ? 10 : 1
                  const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
                  if (!by || busy) return
                  e.preventDefault()
                  setEdit(v => cropTo(v, dragCrop(v.crop, 'move', by[0], by[1], bounds, null)))
                }}
                className="absolute cursor-move border border-white outline-none focus-visible:ring-2 focus-visible:ring-blue-400" style={place}>
                <div aria-hidden className="pointer-events-none absolute inset-x-0 top-1/3 h-1/3 border-y border-white/40" />
                <div aria-hidden className="pointer-events-none absolute inset-y-0 left-1/3 w-1/3 border-x border-white/40" />
                {HANDLES.map(([h, at]) => (
                  <span key={h} data-handle={h} onPointerDown={down(h)} className={`absolute flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center ${at}`}>
                    <span className="h-3 w-3 rounded-sm border border-gray-700 bg-white" />
                  </span>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3 text-sm">
        <div className="flex gap-1.5">
          {button(t('crop.left'), 'M4 4v5h5M4.6 9A8 8 0 1 1 4 13', () => turnTo(-90))}
          {button(t('crop.right'), 'M20 4v5h-5M19.4 9A8 8 0 1 0 20 13', () => turnTo(90))}
          {button(t('crop.flipH'), 'M12 3v18M9 7L3 17h6zM15 7l6 10h-6z', () => setEdit(e => flip(e, natural, 'h')))}
          {button(t('crop.flipV'), 'M3 12h18M7 9L17 3v6zM7 15l10 6v-6z', () => setEdit(e => flip(e, natural, 'v')))}
        </div>
        <div className="flex items-center gap-1.5">
          <NumberField value={crop.width} label={`${t('resize.width')} (px)`} className="w-20"
            onChange={v => setEdit(e => cropTo(e, cropSide(e.crop, 'width', v, bounds, ratio)))} />
          <span aria-hidden>×</span>
          <NumberField value={crop.height} label={`${t('resize.height')} (px)`} className="w-20"
            onChange={v => setEdit(e => cropTo(e, cropSide(e.crop, 'height', v, bounds, ratio)))} />
          <span className="text-gray-400">px</span>
        </div>
      </div>
      <div role="radiogroup" aria-label={t('crop.ratio')} className="mt-3 flex flex-wrap gap-1.5">
        {chip(t('crop.free'), null)}
        {chip(t('crop.original'), bounds.width / bounds.height)}
        {RATIOS.map(([label, r]) => chip(label, r))}
        {chip(t('crop.idPhoto'), ID_PHOTO)}
      </div>

      {written !== picture.format && <p className="mt-3 text-xs text-gray-400 break-keep">{t('crop.becomes', { from: picture.format.toUpperCase(), to: OUTPUT_EXT[written].toUpperCase() })}</p>}
      {picture.animated && <p className="mt-1 text-xs text-gray-400 break-keep">{t('crop.firstFrame')}</p>}
      {(problem ?? error) && <p role="alert" className="mt-3 text-xs text-red-300 break-keep">{problem ?? error}</p>}

      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={() => { setEdit(startEdit(natural)); setRatio(null) }} disabled={busy || isUnchanged(edit, natural)}
          className={`${SECONDARY} mr-auto`}>{t('crop.reset')}</button>
        <button type="button" onClick={onClose} disabled={busy} className={SECONDARY}>{t('picture.cancel')}</button>
        <button type="button" onClick={() => { void apply() }} disabled={busy || !preview || !!problem || isUnchanged(edit, natural)} className={PRIMARY}>
          {busy ? t('crop.applying') : t('crop.apply')}
        </button>
      </div>
    </PictureDialog>
  )
}
