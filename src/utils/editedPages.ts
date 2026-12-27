import type { ImageSetEntry } from '../types/viewerDoc'

/**
 * Pages whose picture was edited here and is not saved yet — when that is all
 * that changed since `saved`. Null when anything else did (pages added,
 * removed or moved): then only saving the whole document keeps the work.
 * `onDisk` holds the ids of edited pictures already written to a file.
 */
export function editedPages(
  saved: ImageSetEntry[], now: ImageSetEntry[], isEdited: (page: number) => boolean, onDisk: ReadonlySet<string>,
): number[] | null {
  if (saved.length !== now.length) return null
  const pages: number[] = []
  for (let i = 0; i < now.length; i++) {
    if (saved[i].src === now[i].src && saved[i].page === now[i].page) continue
    if (!isEdited(i + 1)) return null
    if (!onDisk.has(now[i].src)) pages.push(i + 1)
  }
  return pages
}
