import type { PurchaseItemRowInput, PurchaseRowInput } from '~/data/local-repo'
import { TRANSFER_STATUS_IN_TRANSIT } from '~/core/contracts/constants'
import type { TransferItemRow, TransferRow } from '~/core/contracts/schemas'
import { sumByItem, transferLineKey } from '~/core/transfer/quantities'

/**
 * Turns pulled transfers into rows of the SAME local tables as POs, so scanning, the item list,
 * progress, sessions and location access work on both without a second copy of each. A PO-only
 * screen tells them apart by `kind`.
 *
 * The mapping: the document is a "purchase" whose vendor name is the sending location and whose
 * location is the destination; its lines are one per ITEM (several ERP rows of one item are summed),
 * keyed `<transferId>:<itemMasterId>` so the key survives an admin re-saving the document.
 */
export function toTransferDocuments(
  transfers: readonly TransferRow[],
  items: readonly TransferItemRow[],
): { purchases: PurchaseRowInput[]; purchaseItems: PurchaseItemRowInput[] } {
  const purchases: PurchaseRowInput[] = transfers.map((transfer) => ({
    purchaseId: transfer.transferId,
    number: transfer.number,
    status: TRANSFER_STATUS_IN_TRANSIT,
    // No vendor: a transfer is counted in the stock unit, so there is no conversion to look up.
    vendorId: '',
    vendorName: transfer.fromLocationName,
    locationId: transfer.locationId,
    userId: '',
    companyId: '',
    purchDate: transfer.transferDate,
    totalAmount: '0',
    kind: 'TRANSFER',
    locked: transfer.locked,
  }))

  const byTransfer = new Map<string, TransferItemRow[]>()
  for (const item of items) {
    const rows = byTransfer.get(item.transferId)
    if (rows) rows.push(item)
    else byTransfer.set(item.transferId, [item])
  }

  const purchaseItems: PurchaseItemRowInput[] = []
  for (const [transferId, rows] of byTransfer) {
    const uomByItem = new Map(rows.map((row) => [row.itemMasterId, row.uomId]))
    for (const [itemMasterId, qty] of sumByItem(rows)) {
      purchaseItems.push({
        purchaseItemId: transferLineKey(transferId, itemMasterId),
        purchaseId: transferId,
        itemMasterId,
        qty: String(qty),
        uomId: uomByItem.get(itemMasterId) ?? '',
        receivedQty: '0',
      })
    }
  }
  return { purchases, purchaseItems }
}
