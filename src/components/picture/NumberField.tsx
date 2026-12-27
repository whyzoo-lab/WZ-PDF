import { useState } from 'react'
import { FIELD } from './PictureDialog'

/**
 * A positive number typed freely: what is on screen while typing is what was
 * typed ("1" on the way to "1920", or nothing), and only a usable number is
 * reported. Leaving the field shows the value again.
 */
export function NumberField({ value, onChange, label, decimals = 0, className = '', autoFocus }: {
  value: number
  onChange: (value: number) => void
  label: string
  decimals?: number
  className?: string
  autoFocus?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      type="text" inputMode="decimal" aria-label={label} autoFocus={autoFocus} autoComplete="off"
      value={draft ?? String(Number(value.toFixed(decimals)))}
      onFocus={e => e.target.select()}
      onChange={e => {
        const text = e.target.value.replace(/[^\d.]/g, '')
        setDraft(text)
        const n = Number(text)
        if (text && Number.isFinite(n) && n > 0) onChange(n)
      }}
      onBlur={() => setDraft(null)}
      className={`${FIELD} tabular-nums ${className}`}
    />
  )
}
