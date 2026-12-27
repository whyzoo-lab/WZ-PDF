import { t } from '../../i18n'
import { sourceById } from '../../services/imageSources'
import type { Picture } from '../../services/imageEditRuntime'
import { formatSize } from '../../utils/fileSize'
import { PictureDialog, SECONDARY } from './PictureDialog'

/** What a picture is and where it came from: the file, its pixels, and its EXIF. */
export function PictureInfoDialog({ picture, onClose }: { picture: Picture; onClose: () => void }) {
  const { exif, size } = picture
  const mp = size.width * size.height / 1e6
  // "Apple Apple iPhone" — many makers repeat themselves in the model.
  const camera = exif.model && exif.make && !exif.model.toLowerCase().startsWith(exif.make.toLowerCase())
    ? `${exif.make} ${exif.model}` : exif.model ?? exif.make
  const settings = [
    exif.fNumber && `f/${exif.fNumber}`, exif.exposure && `${exif.exposure}s`, exif.iso && `ISO ${exif.iso}`, exif.focalLength && `${exif.focalLength}mm`,
  ].filter(Boolean).join(' · ')
  const rows: [string, string | undefined][] = [
    [t('picture.name'), picture.name],
    [t('picture.folder'), picture.path?.replace(/[\\/][^\\/]*$/, '')],
    [t('picture.state'), sourceById(picture.entry.src).edited ? t('picture.notSaved') : undefined],
    [t('picture.format'), picture.format.toUpperCase() + (picture.animated ? ` · ${t('picture.animated')}` : '')],
    [t('picture.page'), picture.tiffPage === undefined ? undefined : t('picture.pageOf', { n: picture.tiffPage + 1 })],
    [t('picture.dimensions'), t('picture.pixels', { w: size.width, h: size.height }) + (mp >= 1 ? ` (${t('picture.megapixels', { n: mp.toFixed(1) })})` : '')],
    [t('picture.fileSize'), formatSize(picture.bytes)],
    [t('picture.takenAt'), exif.takenAt],
    [t('picture.camera'), camera],
    [t('picture.lens'), exif.lens],
    [t('picture.settings'), settings || undefined],
    [t('picture.location'), exif.latitude === undefined ? undefined : `${exif.latitude}, ${exif.longitude}`],
  ]
  return (
    <PictureDialog title={t('picture.info')} onClose={onClose}>
      <dl className="mt-4 grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
        {rows.map(([k, v]) => v && (
          <div key={k} className="contents">
            <dt className="text-gray-400">{k}</dt>
            <dd className="select-text [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(exif).length === 0 && <p className="mt-4 text-xs text-gray-400">{t('picture.noExif')}</p>}
      <div className="mt-6 flex justify-end">
        <button type="button" onClick={onClose} className={SECONDARY}>{t('picture.close')}</button>
      </div>
    </PictureDialog>
  )
}
