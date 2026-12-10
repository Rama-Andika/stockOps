import { and, desc, eq, inArray, like } from 'drizzle-orm'
import { getDb, type Database } from '~/server/db/client'
import { str } from '~/server/db/rows'
import { posItemMaster, posPurchase, posReceive, posReceiveItem, vendor } from '~/server/db/schema'
import type { PullScope } from '~/server/services/pull-service'
import { parseOverReceiveMemo } from '~/core/receiving/memo'

/**
 * The over-receive lines admin has to decide on, read back out of the memo markers. Used here
 * for verification and demos.
 *
 * Limited to the locations of `scope`, like the PO download: no location means no rows, never all
 * of them. Newest first, because the list is cut at `limit` and without an order a new entry may
 * never appear.
 */
export async function overReceiveWorklist(scope: PullScope, db: Database = getDb(), limit = 50) {
  if (scope.locationIds.length === 0) return []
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
    .where(
      and(
        like(posReceiveItem.memo, 'PDT|OVER%'),
        inArray(
          posReceive.locationId,
          scope.locationIds.map((id) => BigInt(id)),
        ),
      ),
    )
    // IDs made by this app grow with time, and only this app writes the PDT|OVER memo.
    .orderBy(desc(posReceiveItem.receiveItemId))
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
