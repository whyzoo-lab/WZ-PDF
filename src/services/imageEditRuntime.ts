// Editing a picture for real: decode it whole, draw it through the edit
// (services/imageEdit.ts), encode it. Loaded when an edit or the picture
// information is asked for.
//
// Nothing here touches the file on disk. An edited picture is a new source in
// memory that takes the old one's place in the collection — so undo brings the
// old one back — and a resized one goes to the file the reader names.

import type { ImageSetEntry } from '../types/viewerDoc'
import { t } from '../i18n'
import { findExif, insertExif, keepExif, readExif, type PhotoExif } from './exif'
import { IMAGE_MIME, type ImageFormat } from './imageInfo'
import { paintEntry } from './imageDocAdapter'
import { infoOf, sourceById, sourceFromBytes, tiffPagesOf } from './imageSet'
import {
  editedFileName, editMatrix, limitProblem, outputFormat, outputSize, type OutputFormat, type PictureEdit, type Size,
} from './imageEdit'

/** A photo edited more than once must not wear; this is where JPEG stops showing. */
const EDIT_QUALITY = 0.95

export interface Picture {
  entry: ImageSetEntry
  name: string
  /** Bytes of the file, all pages of a TIFF together. */
  bytes: number
  format: ImageFormat
  size: Size
  alpha: boolean
  animated: boolean
  /** The page of a TIFF that has several, from 0. */
  tiffPage?: number
  path?: string
  exif: PhotoExif
  /** The EXIF block to carry over, if any. */
  exifBlock: Uint8Array | null
}

/** What there is to know about a picture without decoding it. */
export async function pictureOf(entry: ImageSetEntry): Promise<Picture> {
  const src = sourceById(entry.src)
  const info = await infoOf(src)
  const pages = info.format === 'tiff' ? await tiffPagesOf(src) : null
  const size = pages?.[entry.page ?? 0] ?? info
  // JPEG and PNG carry EXIF ahead of the pixels; WebP and HEIC after them.
  const late = info.format === 'webp' || info.format === 'heic'
  const block = findExif(late ? new Uint8Array(await src.read()) : await src.head(256 * 1024))
  return {
    entry, name: src.name, path: src.path,
    bytes: src.size ?? (await src.read()).byteLength,
    format: info.format,
    size: { width: size.width, height: size.height },
    alpha: info.format === 'heic' ? info.alpha === true : info.format !== 'jpeg',
    animated: info.animated,
    tiffPage: pages && pages.length > 1 ? entry.page ?? 0 : undefined,
    exif: block ? readExif(block) : {},
    exifBlock: block ? keepExif(block) : null,
  }
}

function newCanvas(size: Size): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = size.width
  c.height = size.height
  return c
}

/** Give a canvas's memory back now rather than at some later collection. */
export const release = (c: HTMLCanvasElement) => { c.width = c.height = 0 }

export function checkLimits(natural: Size, out: Size): string | null {
  const problem = limitProblem(natural, out)
  return problem && t(problem === 'source' ? 'imageEdit.sourceTooLarge' : 'imageEdit.outputTooLarge')
}

/** The picture at its own size — or, for showing, at most `maxSide` a side. */
export async function decodePicture(p: Picture, maxSide = Infinity): Promise<HTMLCanvasElement> {
  const k = Math.min(1, maxSide / Math.max(p.size.width, p.size.height))
  const canvas = newCanvas({ width: Math.max(1, Math.round(p.size.width * k)), height: Math.max(1, Math.round(p.size.height * k)) })
  await paintEntry(canvas, p.entry)
  return canvas
}

/** Encode, on white where the format has no transparency, with the photo's EXIF. */
async function encode(canvas: HTMLCanvasElement, format: OutputFormat, quality: number, exif: Uint8Array | null): Promise<Uint8Array> {
  const mime = IMAGE_MIME[format]
  const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, mime, quality))
  // A browser that cannot write a format quietly hands back a PNG.
  if (!blob || blob.type !== mime) throw new Error(t('imageEdit.encodeFailed'))
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return format === 'jpeg' && exif ? insertExif(bytes, exif) : bytes
}

function whiteUnder(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d')!
  ctx.globalCompositeOperation = 'destination-over'
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.globalCompositeOperation = 'source-over'
}

/** Turn, mirror and crop a picture into a new one, ready to take its place. */
export async function applyEdit(p: Picture, edit: PictureEdit): Promise<{ entry: ImageSetEntry; size: Size; bytes: number }> {
  const size = outputSize(edit)
  const problem = checkLimits(p.size, size)
  if (problem) throw new Error(problem)
  const full = await decodePicture(p)
  const out = newCanvas(size)
  try {
    const ctx = out.getContext('2d')
    if (!ctx) throw new Error(t('imageEdit.encodeFailed'))
    ctx.setTransform(...editMatrix(edit, p.size))
    ctx.drawImage(full, 0, 0)
    ctx.resetTransform()
    const format = outputFormat(p.format, p.alpha)
    const bytes = await encode(out, format, EDIT_QUALITY, p.exifBlock)
    const src = sourceFromBytes(editedFileName(p.name, format, p.tiffPage), bytes.buffer as ArrayBuffer, { edited: true })
    return { entry: { src: src.id }, size, bytes: bytes.byteLength }
  } finally {
    release(full)
    release(out)
  }
}

/** `full` (the decoded picture) at another size, as a file. */
export async function encodeResized(
  full: HTMLCanvasElement, size: Size, format: OutputFormat, quality: number, exif: Uint8Array | null,
): Promise<Uint8Array> {
  const out = newCanvas(size)
  try {
    const ctx = out.getContext('2d')
    if (!ctx) throw new Error(t('imageEdit.encodeFailed'))
    if (size.width === full.width && size.height === full.height) ctx.drawImage(full, 0, 0)
    else {
      // The decoder's own scaler: drawImage alone aliases when it shrinks a lot.
      const small = await createImageBitmap(full, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' })
      try { ctx.drawImage(small, 0, 0) } finally { small.close() }
    }
    if (format === 'jpeg') whiteUnder(out)
    return await encode(out, format, quality / 100, exif)
  } finally {
    release(out)
  }
}
