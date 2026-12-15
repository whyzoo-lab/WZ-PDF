import { useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../i18n'
import { parsePageRange } from '../../utils/pageRange'

interface PrintPreviewModalProps {
  /** Composited page images (JPEG data URLs), in print order. */
  pages: string[]
  /** Called with the pages chosen (1-based), or undefined for all of them. */
  onConfirm: (pages?: number[]) => void
  onCancel: () => void
}

/**
 * In-app WYSIWYG print preview. Electron ships without Chrome's print preview,
 * so window.print() there only opens the bare OS dialog. We render the exact
 * page images that will be sent to the printer (annotations baked in) and let
 * the user confirm before the system dialog appears.
 *
 * Marked `no-print` so it never ends up on paper — the actual print uses the
 * hidden `#wz-print-root` container.
 */
export function PrintPreviewModal({ pages, onConfirm, onCancel }: PrintPreviewModalProps) {
  const printBtnRef = useRef<HTMLButtonElement>(null)
  // Which pages: chosen here, where the page count is known, rather than in
  // the OS dialog — Electron opens that without a preview, and a custom range
  // typed there failed.
  const [mode, setMode] = useState<'all' | 'pages'>('all')
  const [rangeText, setRangeText] = useState('')
  const range = useMemo(() => parsePageRange(rangeText, pages.length), [rangeText, pages.length])
  const rangeError = mode === 'pages' && 'error' in range
    ? range.error === 'outOfRange' ? t('print.rangeOutOfRange', { total: pages.length })
      : range.error === 'empty' ? t('print.rangeEmpty') : t('print.rangeSyntax')
    : null
  const chosen = mode === 'pages' && 'pages' in range ? range.pages : null
  const shown = useMemo(() => new Set(chosen ?? []), [chosen])
  const canPrint = mode === 'all' || chosen !== null
  const confirm = () => { if (canPrint) onConfirm(chosen ?? undefined) }
  const confirmRef = useRef(confirm)
  useEffect(() => { confirmRef.current = confirm })

  useEffect(() => { printBtnRef.current?.focus() }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onCancel() }
      else if (e.key === 'Enter') {
        // Enter on the radio buttons or the button itself is theirs.
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === 'BUTTON' || (tag === 'INPUT' && (e.target as HTMLInputElement).type === 'radio')) return
        e.preventDefault(); confirmRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('print.previewTitle')}
      data-wz-dim="0.6"
      // pt-10: the card starts below the 32 px row the window buttons sit
      // in; with p-4 its top right corner lay under them.
      className="no-print fixed inset-0 z-[110] flex flex-col bg-black/60 p-4 pt-10"
      onMouseDown={e => { if (e.target === e.currentTarget) onCancel() }}
    >
      <div className="mx-auto flex h-full w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <div>
            <h2 className="text-base font-semibold text-gray-800">{t('print.previewTitle')}</h2>
            <p className="text-xs text-gray-500">{t('print.previewHint')}</p>
          </div>
          <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-600">
            {chosen ? t('print.rangeCount', { count: chosen.length }) : t('print.pageCount', { total: pages.length })}
          </span>
        </div>

        {/* Scrollable page strip */}
        <div className="flex-1 overflow-y-auto bg-gray-200 px-4 py-5">
          <div className="mx-auto flex max-w-3xl flex-col items-center gap-5">
            {pages.map((src, i) => (
              <img
                key={i}
                src={src}
                alt={`page ${i + 1}`}
                data-skipped={chosen && !shown.has(i + 1) ? '' : undefined}
                className={`w-full bg-white shadow-md ring-1 ring-black/5 ${chosen && !shown.has(i + 1) ? 'opacity-30' : ''}`}
                draggable={false}
              />
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <fieldset className="mr-auto flex flex-wrap items-center gap-3 text-sm text-gray-700">
            <legend className="sr-only">{t('print.rangePages')}</legend>
            <label className="flex items-center gap-1.5">
              <input type="radio" name="wz-print-range" checked={mode === 'all'} onChange={() => setMode('all')} />
              {t('print.rangeAll')}
            </label>
            <label className="flex items-center gap-1.5">
              <input type="radio" name="wz-print-range" checked={mode === 'pages'} onChange={() => setMode('pages')} />
              {t('print.rangePages')}
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={rangeText}
              placeholder={t('print.rangePlaceholder')}
              aria-label={t('print.rangePages')}
              aria-invalid={rangeError ? true : undefined}
              onFocus={() => setMode('pages')}
              onChange={e => { setRangeText(e.target.value); setMode('pages') }}
              className={`w-32 rounded-md border px-2 py-1 text-sm ${rangeError && rangeText ? 'border-red-400' : 'border-gray-300'}`}
            />
            {rangeError && rangeText && <span role="alert" className="text-xs text-red-600">{rangeError}</span>}
          </fieldset>
          <button
            onClick={onCancel}
            className="rounded-lg bg-gray-100 px-4 py-1.5 text-sm text-gray-700 hover:bg-gray-200"
          >
            {t('print.cancel')}
          </button>
          <button
            ref={printBtnRef}
            onClick={confirm}
            disabled={!canPrint}
            className="rounded-lg bg-blue-600 px-5 py-1.5 text-sm font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('print.doPrint')}
          </button>
        </div>
      </div>
    </div>
  )
}
