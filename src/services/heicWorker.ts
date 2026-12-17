// Decodes HEIC pictures off the page's main thread (services/heicImage.ts).
//
// One worker serves every HEIC page of a document — a folder of phone photos
// is the usual case — so libheif is initialised once, not per picture.

import { decodeHeic, heicSize } from './heicDecode'

interface Request { id: number; op: 'size' | 'decode'; bytes: Uint8Array }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<Request>) => void) | null
  postMessage(m: unknown, transfer?: Transferable[]): void
}

scope.onmessage = async e => {
  const { id, op, bytes } = e.data
  try {
    if (op === 'size') {
      scope.postMessage({ id, size: await heicSize(bytes) })
    } else {
      const image = await decodeHeic(bytes)
      scope.postMessage({ id, image }, [image.data.buffer])
    }
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) })
  }
}
