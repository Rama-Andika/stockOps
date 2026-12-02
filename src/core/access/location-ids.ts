/**
 * Location access helpers shared by server and device. Pure: no I/O.
 *
 * Location ids are bigint values carried as decimal strings. They are compared and sorted as text
 * (shorter first, then lexicographic), which equals numeric order for canonical decimals and never
 * goes through a JavaScript number.
 */

/**
 * The segment that holds the locations. Found by NAME and COUNT, never by id, because segment ids
 * differ per tenant database. Changing either value silently empties every user's access.
 */
export const LOCATION_SEGMENT_NAME = 'Lokasi'
export const LOCATION_SEGMENT_COUNT = 1

function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  if (a < b) return -1
  return a > b ? 1 : 0
}

/**
 * Unique, sorted, positive location ids. Anything that is not a canonical positive decimal
 * (empty, '0', '007', 'abc') is dropped: 0 is how the ERP stores "no location".
 */
export function normalizeLocationIds(ids: Iterable<string>): string[] {
  const unique = new Set<string>()
  for (const id of ids) {
    if (/^[1-9]\d*$/.test(id)) unique.add(id)
  }
  return [...unique].sort(compareIds)
}

/** True when both lists hold the same locations, whatever their order or duplicates. */
export function sameLocationIds(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeLocationIds(a)
  const right = normalizeLocationIds(b)
  return left.length === right.length && left.every((id, index) => id === right[index])
}
