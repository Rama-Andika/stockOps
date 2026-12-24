/**
 * The two reads of a transfer that the download and the push share, so both judge "can this
 * document be received" by the same rule.
 */

import { sql } from 'drizzle-orm'
import type { Database } from '~/server/db/client'
import { rowsOf, str } from '~/server/db/rows'
import { sameQuantities, sumByItem } from '~/core/transfer/quantities'
import { STOCK_TYPE_TRANSFER_IN, TRANSIT_LOCATION_TYPE } from '~/core/contracts/constants'

type Row = Record<string, unknown>

export interface TransferItemRecord {
  transferItemId: string
  transferId: string
  itemMasterId: string
  qty: string
}

export interface TransitStockRecord {
  stockId: string
  transferId: string
  transferItemId: string
  itemMasterId: string
  qty: string
  locationId: string
}

function idList(ids: readonly string[]) {
  return sql.join(
    ids.map((id) => sql`${BigInt(id)}`),
    sql`, `,
  )
}

export async function readTransferItems(
  db: Database,
  transferIds: readonly string[],
): Promise<TransferItemRecord[]> {
  if (transferIds.length === 0) return []
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT transfer_item_id, transfer_id, item_master_id, qty
      FROM pos_transfer_item
      WHERE transfer_id IN (${idList(transferIds)})
      ORDER BY transfer_item_id
    `),
  )
  return rows.map((row) => ({
    transferItemId: str(row.transfer_item_id),
    transferId: str(row.transfer_id),
    itemMasterId: str(row.item_master_id),
    qty: str(row.qty ?? '0'),
  }))
}

/**
 * The stock the ERP parked in the transit location when the document was sent: one row per document
 * line. Receiving moves exactly these rows on to the destination.
 */
export async function readTransitRows(
  db: Database,
  transferIds: readonly string[],
): Promise<TransitStockRecord[]> {
  if (transferIds.length === 0) return []
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT s.stock_id, s.transfer_id, s.transfer_item_id, s.item_master_id, s.qty, s.location_id
      FROM pos_stock s
      JOIN pos_location l ON l.location_id = s.location_id AND l.type = ${TRANSIT_LOCATION_TYPE}
      WHERE s.transfer_id IN (${idList(transferIds)})
        AND s.type = ${STOCK_TYPE_TRANSFER_IN} AND s.in_out = 1 AND s.status = 'APPROVED'
      ORDER BY s.stock_id
    `),
  )
  return rows.map((row) => ({
    stockId: str(row.stock_id),
    transferId: str(row.transfer_id),
    transferItemId: str(row.transfer_item_id),
    itemMasterId: str(row.item_master_id),
    qty: str(row.qty ?? '0'),
    locationId: str(row.location_id),
  }))
}

/**
 * True when the transit stock of ONE document covers exactly what the document lists, item by item.
 * A document without items is not receivable either.
 */
export function isStockComplete(
  items: readonly TransferItemRecord[],
  transit: readonly TransitStockRecord[],
): boolean {
  const sent = sumByItem(items)
  return sent.size > 0 && sameQuantities(sent, sumByItem(transit))
}
