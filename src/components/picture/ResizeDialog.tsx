import { useEffect, useRef, useState } from 'react'
import { t } from '../../i18n'
import {
  OUTPUT_EXT, outputFormat, qualityLevel, resizedFileName, resizeSide, type OutputFormat, type Size, type SizeUnit,
} from '../../services/imageEdit'
import { checkLimits, decodePicture, encodeResized, release, type Picture } from '../../services/imageEditRuntime'
import { IMAGE_MIME } from '../../services/imageInfo'
import { pickSaveTarget, saveBlobTo } from '../../utils/download'
import { errorMessage } from '../../utils/errors'
import { formatSize } from '../../utils/fileSize'
import { NumberField } from './NumberField'
import { FIELD, PictureDialog, PRIMARY, SECONDARY } from './PictureDialog'

const FORMATS: { id: OutputFormat; label: string }[] = [{ id: 'jpeg', label: 'JPEG' }, { id: 'png', label: 'PNG' }, { id: 'webp', label: 'WebP' }]

/**
 * Resize a picture to a new file, laid out like the Windows Photos dialog the
 * reader knows: unit, width and height with a link between them, file type,
 * quality, and the size before and after. "After" is measured, not guessed —
 * the picture is really encoded — and those bytes are what is then saved.
 */
export function ResizeDialog({ picture, onSaved, onClose }: {
  picture: Picture
  onSaved: (message: string) => void
  onClose: () => void
}) {
  const natural = picture.size
  const [unit, setUnit] = useState<SizeUnit>('px')
  const [size, setSize] = useState<Size>(natural)
  const [linked, setLinked] = useState(true)
  const [format, setFormat] = useState<OutputFormat>(() => outputFormat(picture.format, picture.alpha))
  const [quality, setQuality] = useState(80)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Decoded once; every measurement and the save scale from it.
  const [full, setFull] = useState<HTMLCanvasElement | null>(null)
  const sourceProblem = checkLimits(natural, { width: 1, height: 1 })
  useEffect(() => {
    if (sourceProblem) return
    let gone = false
    let canvas: HTMLCanvasElement | null = null
    decodePicture(picture).then(c => {
      canvas = c
      if (gone) release(c)
      else setFull(c)
    }, err => { if (!gone) setError(errorMessage(err)) })
    return () => { gone = true; if (canvas) release(canvas) }
  }, [picture, sourceProblem])

  const problem = sourceProblem ?? checkLimits(natural, size)
  const key = `${size.width}x${size.height} ${format} ${format === 'png' ? '' : quality}`
  const [measured, setMeasured] = useState<{ key: string; bytes: Uint8Array } | null>(null)
  useEffect(() => {
    if (!full || problem) return
    let gone = false
    const timer = setTimeout(() => {
      encodeResized(full, size, format, quality, picture.exifBlock).then(
        bytes => { if (!gone) { setMeasured({ key, bytes }); setError(null) } },
        err => { if (!gone) setError(errorMessage(err)) },
      )
    }, 250)
    return () => { gone = true; clearTimeout(timer) }
    // `key` stands for size, format and quality.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, key, problem, picture])

  const type = (side: 'width' | 'height', value: number) => setSize(s => resizeSide(natural, s, side, value, unit, linked))
  const shown = (side: 'width' | 'height') => (unit === 'px' ? size[side] : size[side] / natural[side] * 100)
  const suffix = unit === 'px' ? '(px)' : '(%)'

  const busy = useRef(false)
  const save = async () => {
    if (!full || problem || busy.current) return
    busy.current = true
    try {
      const name = resizedFileName(picture.name, size, format)
      // Asked first, while the click still counts for the picker.
      const target = await pickSaveTarget(name, {
        description: FORMATS.find(f => f.id === format)!.label,
        accept: { [IMAGE_MIME[format]]: format === 'jpeg' ? ['.jpg', '.jpeg'] : [`.${OUTPUT_EXT[format]}`] },
      })
      if (target.kind === 'canceled') return
      setSaving(true)
      const bytes = measured?.key === key ? measured.bytes : await encodeResized(full, size, format, quality, picture.exifBlock)
      await saveBlobTo(target, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: IMAGE_MIME[format] }), name)
      onSaved(t('resize.done', { name: target.kind === 'file' ? target.handle.name : name, size: formatSize(bytes.byteLength) }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  const notes = [
    picture.animated && t('resize.firstFrame'),
    picture.alpha && picture.format !== 'bmp' && picture.format !== 'tiff' && format === 'jpeg' && t('resize.whiteBack'),
    (size.width > natural.width || size.height > natural.height) && t('resize.enlarge'),
  ].filter(Boolean)
  const ext = /\.[A-Za-z0-9]{1,5}$/.exec(picture.name)?.[0].toLowerCase() ?? `.${picture.format}`
  const row = (label: string, s: Size, bytes: string, e: string) => (
    <tr>
      <th scope="row" className="py-1 pr-3 text-left font-semibold">{label}</th>
      <td className="py-1 pr-3 text-right">{t('picture.pixels', { w: s.width, h: s.height })}</td>
      <td className="py-1 pr-3 text-right">{bytes}</td>
      <td className="py-1 text-right">{e}</td>
    </tr>
  )

  return (
    <PictureDialog title={t('resize.title')} busy={saving} onClose={onClose}>
      <div className="mt-5 grid grid-cols-[minmax(0,1fr)_9.5rem_4.5rem] items-center gap-y-3 text-sm">
        <label htmlFor="wz-resize-unit" className="font-semibold">{t('resize.unit')}</label>
        <select id="wz-resize-unit" value={unit} onChange={e => setUnit(e.target.value as SizeUnit)} className={`${FIELD} w-full`}>
          <option value="px">{t('resize.px')}</option>
          <option value="percent">{t('resize.percent')}</option>
        </select>
        <span />

        <span>{t('resize.width')} <span className="text-gray-400">{suffix}</span></span>
        <NumberField key={`w-${unit}`} value={shown('width')} decimals={unit === 'px' ? 0 : 1} onChange={v => type('width', v)}
          label={`${t('resize.width')} ${suffix}`} className="w-full" autoFocus />
        {/* The bracket that ties the two fields, and the switch on it. */}
        <div className="row-span-2 flex h-full items-center pl-2.5">
          <span aria-hidden className={`h-12 w-3 border-y border-r ${linked ? 'border-gray-300' : 'border-gray-600'}`} />
          <button type="button" role="switch" aria-checked={linked} aria-label={t('resize.link')} title={t('resize.link')}
            onClick={() => {
              // Linking again follows the width, so the two agree from here on.
              if (!linked) setSize(s => resizeSide(natural, s, 'width', s.width, 'px', true))
              setLinked(!linked)
            }}
            className={`ml-2 flex h-7 w-7 items-center justify-center rounded-md ${linked ? 'bg-blue-600 text-white' : 'bg-white/10 text-gray-300'}`}>
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M10 8H7a4 4 0 0 0 0 8h3M14 8h3a4 4 0 0 1 0 8h-3" />{linked && <path d="M8.5 12h7" />}
            </svg>
          </button>
        </div>
        <span>{t('resize.height')} <span className="text-gray-400">{suffix}</span></span>
        <NumberField key={`h-${unit}`} value={shown('height')} decimals={unit === 'px' ? 0 : 1} onChange={v => type('height', v)}
          label={`${t('resize.height')} ${suffix}`} className="w-full" />
      </div>

      <div className="mt-5 grid grid-cols-[8.5rem_minmax(0,1fr)] items-end gap-x-5 text-sm">
        <div>
          <label htmlFor="wz-resize-format" className="mb-1.5 block font-semibold">{t('resize.format')}</label>
          <select id="wz-resize-format" value={format} onChange={e => setFormat(e.target.value as OutputFormat)} className={`${FIELD} w-full`}>
            {FORMATS.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="wz-resize-quality" className="mb-1.5 block">
            <span className="font-semibold">{t('resize.quality')}</span>{' '}
            {format === 'png' ? t('resize.lossless') : `${quality}% (${t(`resize.level.${qualityLevel(quality)}`)})`}
          </label>
          <input id="wz-resize-quality" type="range" min={1} max={100} value={format === 'png' ? 100 : quality} disabled={format === 'png'}
            onChange={e => setQuality(Number(e.target.value))} className="h-9 w-full accent-blue-500 disabled:opacity-40" />
        </div>
      </div>

      <table className="mt-5 w-full rounded-lg bg-black/25 text-sm tabular-nums [border-spacing:0.75rem_0.25rem] [border-collapse:separate]">
        <tbody>
          {row(t('resize.now'), natural, formatSize(picture.bytes), ext)}
          {row(t('resize.new'), size, problem || error ? '–' : measured?.key === key ? formatSize(measured.bytes.byteLength) : t('resize.measuring'), `.${OUTPUT_EXT[format]}`)}
        </tbody>
      </table>

      {notes.map(n => <p key={String(n)} className="mt-2 text-xs text-gray-400 break-keep">{n}</p>)}
      {(problem ?? error) && <p role="alert" className="mt-2 text-xs text-red-300 break-keep">{problem ?? error}</p>}

      <div className="mt-6 grid grid-cols-2 gap-3">
        <button type="button" onClick={() => { void save() }} disabled={!full || !!problem || saving} className={PRIMARY}>
          {saving ? t('resize.saving') : t('picture.save2')}
        </button>
        <button type="button" onClick={onClose} disabled={saving} className={SECONDARY}>{t('picture.cancel')}</button>
      </div>
    </PictureDialog>
  )
}
