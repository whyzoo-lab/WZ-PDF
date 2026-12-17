// HEIC pages, as the image collection draws them (services/imageDocAdapter.ts).
//
// Decoding happens in services/heicWorker.ts. The worker is started on first
// use and stopped after a minute without work: libheif's wasm heap only ever
// grows (a 12-megapixel photo takes it past 100 MB), and ending the worker is
// the one way to hand that back.
//
// There is deliberately no fallback that decodes on the page: it would make
// the bundler emit libheif a second time (2 MB), for environments — jsdom —
// that never open a HEIC. Every browser and Electron window has workers.

import type { ImageSource } from './imageSources'
import type { HeicImage, HeicSize } from './heicDecode'

const IDLE_MS = 60_000

type Reply = { id: number; size?: HeicSize; image?: HeicImage; error?: string }

let worker: Worker | null = null
let idle: ReturnType<typeof setTimeout> | null = null
let nextId = 1
const pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>()

function stopWorker(reason?: Error): void {
  worker?.terminate()
  worker = null
  for (const p of pending.values()) p.reject(reason ?? new Error('HEIC decoder stopped'))
  pending.clear()
}

function startWorker(): Worker {
  const w = new Worker(new URL('./heicWorker.ts', import.meta.url), { type: 'module' })
  w.onmessage = (e: MessageEvent<Reply>) => {
    const p = pending.get(e.data.id)
    if (!p) return
    pending.delete(e.data.id)
    if (e.data.error) p.reject(new Error(e.data.error))
    else p.resolve(e.data)
    if (!pending.size) idle = setTimeout(() => stopWorker(), IDLE_MS)
  }
  w.onerror = e => {
    e.preventDefault()
    stopWorker(new Error(e.message || 'HEIC decoder failed'))
  }
  return w
}

function ask(op: 'size' | 'decode', bytes: Uint8Array): Promise<Reply> {
  if (idle) { clearTimeout(idle); idle = null }
  if (typeof Worker === 'undefined') return Promise.reject(new Error('HEIC pictures need Web Workers'))
  worker ??= startWorker()
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    // A copy, not a transfer: the read cache (imageSources) keeps these bytes.
    worker!.postMessage({ id, op, bytes })
  })
}

/** The picture's displayed size and whether it has transparency. */
export async function heicSizeOf(bytes: Uint8Array): Promise<HeicSize> {
  return (await ask('size', bytes)).size!
}

async function decode(bytes: Uint8Array): Promise<HeicImage> {
  return (await ask('decode', bytes)).image!
}

// A zoom re-renders the page at another size; decoding again each time would
// cost a quarter of a second per step. The last two pictures are held.
const HELD = 2
const held: { id: string; image: Promise<HeicImage> }[] = []

/** A source's picture as RGBA at its own size (cached for the last two). */
export function heicImageOf(src: ImageSource): Promise<HeicImage> {
  const i = held.findIndex(h => h.id === src.id)
  if (i >= 0) {
    const [hit] = held.splice(i, 1)
    held.unshift(hit)
    return hit.image
  }
  const image = src.read().then(b => decode(new Uint8Array(b)))
  held.unshift({ id: src.id, image })
  held.length = Math.min(held.length, HELD)
  image.catch(() => {
    const k = held.findIndex(h => h.id === src.id)
    if (k >= 0) held.splice(k, 1)
  })
  return image
}
