import { useEffect, useId, useRef, type ReactNode } from 'react'

/**
 * The frame the picture dialogs share. `data-wz-keys="own"` keeps the app's
 * shortcuts out while it is open (hooks/useGlobalShortcuts); Escape closes it
 * unless something is being written.
 */
export function PictureDialog({ title, busy = false, wide = false, onClose, children }: {
  title: string
  busy?: boolean
  wide?: boolean
  onClose: () => void
  children: ReactNode
}) {
  const id = useId()
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    // Focus has to be inside for the keys to be the dialog's; a field in it may
    // already have taken it.
    if (!box.current?.contains(document.activeElement)) box.current?.focus()
    return () => before?.focus?.()
  }, [])
  return (
    <div data-wz-keys="own" data-wz-dim="0.6" className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 px-4 pb-4 pt-10 no-print"
      onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Escape') { e.preventDefault(); if (!busy) onClose() }
      }}
      onContextMenu={e => e.stopPropagation()}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
        className={`max-h-full w-full overflow-y-auto rounded-xl bg-gray-800 p-6 text-gray-100 shadow-2xl outline-none ring-1 ring-white/10 ${wide ? 'max-w-3xl' : 'max-w-md'}`}>
        <h2 id={id} className="text-lg font-semibold">{title}</h2>
        {children}
      </div>
    </div>
  )
}

export const PRIMARY = 'rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-40'
export const SECONDARY = 'rounded-md bg-white/10 px-4 py-2 text-sm text-gray-100 hover:bg-white/15 disabled:opacity-40'
export const FIELD = 'h-9 rounded-md border border-white/10 bg-gray-700 px-3 text-sm text-gray-100 outline-none focus:border-blue-400'
