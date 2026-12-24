/**
 * Quantity rules of receiving a transfer document. Pure, shared by the device (the difference
 * screen) and the server (what gets written), so the two cannot disagree.
 *
 * Everything is counted per ITEM, never per document row: the ERP may list one item on several
 * rows, and it may delete and re-insert rows when an admin edits the document.
 */

import { dec2 } from '~/core/money/num'

export interface QtyRow {
  itemMasterId: string
  /** The database hands decimals back as strings. */
  qty: number | string | null
}

/** Key of the one local line that stands for all rows of an item on a transfer. */
export function transferLineKey(transferId: string, itemMasterId: string): string {
  return `${transferId}:${itemMasterId}`
}

/** Total qty per item. Items whose total is zero are left out. */
export function sumByItem(rows: ReadonlyArray<QtyRow>): Map<string, number> {
  const totals = new Map<string, number>()
  for (const row of rows) {
    const total = dec2((totals.get(row.itemMasterId) ?? 0) + Number(row.qty ?? 0))
    totals.set(row.itemMasterId, total)
  }
  for (const [itemMasterId, total] of totals) {
    if (total === 0) totals.delete(itemMasterId)
  }
  return totals
}

export function sameQuantities(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): boolean {
  if (a.size !== b.size) return false
  return [...a].every(([itemMasterId, qty]) => b.get(itemMasterId) === qty)
}

export interface ItemDiff {
  itemMasterId: string
  sent: number
  scanned: number
  /** What is accepted on the original document: never more than was sent. */
  received: number
  short: number
  excess: number
}

/** Items counted that the document does not list (any more). Such a count cannot be sent. */
export function notOnDocument(
  sent: ReadonlyMap<string, number>,
  scanned: ReadonlyMap<string, number>,
): string[] {
  return [...scanned.keys()].filter((itemMasterId) => !sent.has(itemMasterId))
}

/**
 * One entry per item that was SENT. An item that was scanned but never sent has no entry: callers
 * must refuse such a scan before they get here.
 */
export function diffQuantities(
  sent: ReadonlyMap<string, number>,
  scanned: ReadonlyMap<string, number>,
): ItemDiff[] {
  return [...sent].map(([itemMasterId, sentQty]) => {
    const scannedQty = scanned.get(itemMasterId) ?? 0
    return {
      itemMasterId,
      sent: sentQty,
      scanned: scannedQty,
      received: Math.min(sentQty, scannedQty),
      short: Math.max(0, dec2(sentQty - scannedQty)),
      excess: Math.max(0, dec2(scannedQty - sentQty)),
    }
  })
}

/** Spreads a received total over the rows of one item: each row takes up to its own qty, in order. */
export function allocate(rowQtys: ReadonlyArray<number>, total: number): number[] {
  let left = total
  return rowQtys.map((qty) => {
    const taken = Math.max(0, Math.min(qty, left))
    left = dec2(left - taken)
    return taken
  })
}
