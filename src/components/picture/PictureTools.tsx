import { useEffect, useState } from 'react'
import type { ImageSetEntry } from '../../types/viewerDoc'
import type { PictureEdit, Size } from '../../services/imageEdit'
import { pictureOf, type Picture } from '../../services/imageEditRuntime'
import { CropDialog } from './CropDialog'
import { PictureInfoDialog } from './PictureInfoDialog'
import { ResizeDialog } from './ResizeDialog'

export type PictureTool = 'info' | 'resize' | 'crop'

/** The picture dialog asked for, once the picture's header has been read. */
export function PictureTools({ tool, entry, onApply, onSaved, onError, onClose }: {
  tool: PictureTool
  entry: ImageSetEntry
  onApply: (result: { entry: ImageSetEntry; size: Size; edit: PictureEdit; natural: Size }) => void
  onSaved: (message: string) => void
  onError: (err: unknown) => void
  onClose: () => void
}) {
  const [picture, setPicture] = useState<Picture | null>(null)
  useEffect(() => {
    let gone = false
    pictureOf(entry).then(p => { if (!gone) setPicture(p) }, err => { if (!gone) onError(err) })
    return () => { gone = true }
  // Read once for the picture the dialog was opened on.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry])
  if (!picture) return null
  if (tool === 'info') return <PictureInfoDialog picture={picture} onClose={onClose} />
  if (tool === 'resize') return <ResizeDialog picture={picture} onSaved={onSaved} onClose={onClose} />
  return <CropDialog picture={picture} onApply={r => onApply({ ...r, natural: picture.size })} onClose={onClose} />
}
