import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/** The right-click menu on a picture, at the pointer and kept on screen. */
export function PictureMenu({ at, label, items, onClose }: {
  at: { x: number; y: number }
  label: string
  items: { label: string; run: () => void }[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: at.x, top: at.y })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setPos({
      left: Math.max(4, Math.min(at.x, window.innerWidth - el.offsetWidth - 4)),
      top: Math.max(4, Math.min(at.y, window.innerHeight - el.offsetHeight - 4)),
    })
    el.querySelector('button')?.focus()
  }, [at])
  useEffect(() => {
    const onDown = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose() }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('wheel', onDown, { capture: true, passive: true })
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('wheel', onDown, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  return createPortal(
    <div ref={ref} role="menu" aria-label={label} data-wz-keys="own" style={pos}
      className="fixed z-[90] min-w-[170px] rounded-lg border border-gray-600 bg-gray-800 py-1 shadow-xl no-print"
      onContextMenu={e => e.preventDefault()}
      onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); onClose(); return }
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        e.preventDefault()
        const all = [...ref.current!.querySelectorAll('button')]
        all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length].focus()
      }}>
      {items.map(i => (
        <button key={i.label} type="button" role="menuitem" onClick={() => { onClose(); i.run() }}
          className="block w-full px-3 py-1.5 text-left text-xs text-gray-200 outline-none hover:bg-gray-700 focus:bg-gray-700">{i.label}</button>
      ))}
    </div>,
    document.body,
  )
}
