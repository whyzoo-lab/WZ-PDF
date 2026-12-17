// HEIC/HEIF pictures through libheif (libheif-js, LGPL-3.0, with libde265 for
// HEVC). Chromium has no HEIC decoder, and HEIC is what iPhones and most
// Android phones save photos as.
//
// The library is the unmodified `libheif-bundle.mjs` (the wasm inlined), loaded
// the first time a HEIC is opened, so nothing of it is on the startup path. In
// the app this module runs inside services/heicWorker.ts: decoding a
// 12-megapixel photo takes ~0.25 s, which would otherwise be a stall per page.
//
// The size, rotation (`irot`) and mirroring (`imir`) are libheif's to work
// out: an iPhone photo is a grid of 512 px tiles whose turn is a property
// stored beside them, so the header alone would give the wrong shape.

/** Pictures larger than this are refused rather than decoded (4 bytes a pixel). */
export const MAX_HEIC_PIXELS = 200 * 1000 * 1000

// An error comes back as an object carrying `code` (an embind enum value);
// a handle or picture has none.
interface Handle { code?: unknown }
interface Decoded {
  code?: unknown
  image: unknown
  width: number
  height: number
  channels: { data: Uint8Array; stride: number }[]
}
interface Libheif {
  heif_context_alloc(): unknown
  heif_context_free(ctx: unknown): void
  heif_context_read_from_memory(ctx: unknown, bytes: Uint8Array): { code: unknown; message?: string }
  heif_js_context_get_primary_image_handle(ctx: unknown): Handle
  heif_image_handle_get_width(h: Handle): number
  heif_image_handle_get_height(h: Handle): number
  heif_image_handle_has_alpha_channel(h: Handle): number
  heif_image_handle_release(h: Handle): void
  heif_js_decode_image2(h: Handle, colorspace: unknown, chroma: unknown): Decoded
  heif_image_release(img: unknown): void
  heif_colorspace: { heif_colorspace_RGB: unknown }
  heif_chroma: { heif_chroma_interleaved_RGBA: unknown }
  heif_error_code: { heif_error_Ok: unknown }
}

let lib: Promise<Libheif> | null = null
const loadLibheif = (): Promise<Libheif> =>
  (lib ??= import('libheif-js/libheif-wasm/libheif-bundle.mjs')
    .then(m => (m.default as () => Libheif)())
    .catch(err => { lib = null; throw err }))

export interface HeicSize { width: number; height: number; alpha: boolean }
export interface HeicImage { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> }

/** Open the file's primary picture, run `work` on it, and free everything. */
async function withPrimary<T>(bytes: Uint8Array, work: (h: Handle, heif: Libheif) => T): Promise<T> {
  const heif = await loadLibheif()
  const ctx = heif.heif_context_alloc()
  if (!ctx) throw new Error('HEIC: out of memory')
  try {
    const read = heif.heif_context_read_from_memory(ctx, bytes)
    if (read.code !== heif.heif_error_code.heif_error_Ok) throw new Error(`Not a HEIC picture this app can read (${read.message || read.code})`)
    const handle = heif.heif_js_context_get_primary_image_handle(ctx)
    if (!handle || handle.code) throw new Error('HEIC: no primary picture')
    try {
      return work(handle, heif)
    } finally {
      heif.heif_image_handle_release(handle)
    }
  } finally {
    heif.heif_context_free(ctx)
  }
}

function sizeOf(h: Handle, heif: Libheif): HeicSize {
  return {
    width: heif.heif_image_handle_get_width(h),
    height: heif.heif_image_handle_get_height(h),
    alpha: heif.heif_image_handle_has_alpha_channel(h) !== 0,
  }
}

/** The picture's displayed size (rotation applied) and whether it has transparency. */
export function heicSize(bytes: Uint8Array): Promise<HeicSize> {
  return withPrimary(bytes, sizeOf)
}

/** The primary picture as packed RGBA, turned and mirrored as the file asks. */
export function decodeHeic(bytes: Uint8Array): Promise<HeicImage> {
  return withPrimary(bytes, (h, heif) => {
    const { width, height } = sizeOf(h, heif)
    if (!width || !height || width * height > MAX_HEIC_PIXELS) {
      throw new Error(`HEIC picture too large to show (${width} x ${height})`)
    }
    const img = heif.heif_js_decode_image2(h, heif.heif_colorspace.heif_colorspace_RGB, heif.heif_chroma.heif_chroma_interleaved_RGBA)
    if (!img || img.code || !img.channels?.length) throw new Error('HEIC: the picture could not be decoded')
    try {
      // Rows are padded (stride > width * 4), and the data is a view into the
      // wasm heap that the release below frees: copy it out, packed.
      const { data: src, stride } = img.channels[0]
      const w = img.width, rowBytes = w * 4
      const data = new Uint8ClampedArray(new ArrayBuffer(rowBytes * img.height))
      for (let y = 0; y < img.height; y++) data.set(src.subarray(y * stride, y * stride + rowBytes), y * rowBytes)
      return { width: w, height: img.height, data }
    } finally {
      heif.heif_image_release(img.image)
    }
  })
}
