import { eq, like } from 'drizzle-orm'
import { getDb, type Database } from '~/server/db/client'
import { str } from '~/server/db/rows'
import { posItemMaster, posPurchase, posReceive, posReceiveItem, vendor } from '~/server/db/schema'
import { parseOverReceiveMemo } from '~/core/receiving/memo'

/**
 * The over-receive lines admin has to decide on, read back out of the memo markers. Used here
 * for verification and demos.
 */
export async function overReceiveWorklist(db: Database = getDb(), limit = 50) {
  const rows = await db
    .select({
      receiveId: posReceive.receiveId,
      number: posReceive.number,
      receiveItemId: posReceiveItem.receiveItemId,
      purchaseId: posReceive.purchaseId,
      purchaseNumber: posPurchase.number,
      vendorName: vendor.name,
      itemMasterId: posReceiveItem.itemMasterId,
      itemName: posItemMaster.name,
      memo: posReceiveItem.memo,
    })
    .from(posReceiveItem)
    .innerJoin(posReceive, eq(posReceive.receiveId, posReceiveItem.receiveId))
    .leftJoin(posPurchase, eq(posPurchase.purchaseId, posReceive.purchaseId))
    .leftJoin(vendor, eq(vendor.vendorId, posReceive.vendorId))
    .leftJoin(posItemMaster, eq(posItemMaster.itemMasterId, posReceiveItem.itemMasterId))
    .where(like(posReceiveItem.memo, 'PDT|OVER%'))
    .limit(limit)

  return rows.map((row) => {
    const parsed = parseOverReceiveMemo(row.memo)
    return {
      receiveId: str(row.receiveId),
      number: row.number ?? null,
      receiveItemId: str(row.receiveItemId),
      purchaseId: str(row.purchaseId),
      purchaseNumber: row.purchaseNumber ?? null,
      vendorName: row.vendorName ?? '',
      itemMasterId: str(row.itemMasterId),
      itemName: row.itemName ?? '',
      orderedQty: parsed?.orderedQty ?? 0,
      newTotal: parsed?.newTotal ?? 0,
      excess: parsed?.excess ?? 0,
      memo: row.memo ?? '',
    }
  })
}
