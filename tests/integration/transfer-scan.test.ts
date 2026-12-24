import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository } from '~/data/local-repo'
import { addScannedItem } from '~/features/receiving/scanning'
import { toTransferDocuments } from '~/features/sync/transfer-rows'
import { buildTransferPayloads } from '~/features/sync/engine'

/** Scan pada dokumen transfer: satuan stok, tanpa konversi vendor, barang asing ditolak. */

let db: StockOpsDb
let repo: LocalRepository
let sessionId: string

const item = (itemMasterId: string, code: string) => ({
  itemMasterId,
  code,
  barcode: null,
  barcode2: null,
  barcode3: null,
  name: `BARANG ${code}`,
  uomStockId: 'pcs',
  uomPurchaseId: 'box',
})

beforeEach(async () => {
  db = new StockOpsDb(`stockops_trfscan_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
  const documents = toTransferDocuments(
    [
      {
        transferId: '900',
        number: '28110250009',
        transferDate: null,
        locationId: 'L2',
        fromLocationName: 'GUDANG',
        locked: false,
      },
    ],
    [{ transferItemId: '1', transferId: '900', itemMasterId: 'I1', qty: '10', uomId: 'pcs' }],
  )
  await repo.replaceMasterData({
    ...documents,
    items: [item('I1', 'A-1'), item('I2', 'A-2')],
    units: [],
    vendors: [],
    vendorItems: [],
  })
  sessionId = (await repo.createSession({ purchaseId: '900', userId: 'U1', deviceId: 'd' }))
    .sessionId
})

afterEach(async () => {
  await db.delete()
})

describe('scan transfer', () => {
  it('mencatat dalam satuan stok dengan faktor 1', async () => {
    const result = await addScannedItem(repo, sessionId, '900', 'A-1', 3)

    expect(result.ok).toBe(true)
    expect(result.line).toMatchObject({
      purchaseItemId: '900:I1',
      qty: 3,
      convQty: 1,
      convFound: true,
      uomPurchaseId: 'pcs',
      uomId: 'pcs',
    })
  })

  it('menolak barang yang tidak ada di dokumen', async () => {
    const result = await addScannedItem(repo, sessionId, '900', 'A-2', 1)

    expect(result).toMatchObject({
      ok: false,
      message: '"BARANG A-2" bukan bagian dari dokumen transfer ini.',
    })
  })
})

describe('transfer tanpa barang yang datang', () => {
  const finalize = (input: { transferNote?: string; nothingReceived?: boolean }) =>
    repo.finalizeSession(sessionId, {
      invoiceNumber: '',
      doNumber: '',
      receiveDate: '2025-10-25 08:00:00',
      ...input,
    })

  it('tanpa pernyataan dan alasan tidak bisa diselesaikan', async () => {
    await expect(finalize({})).rejects.toThrow('Belum ada item')
    await expect(finalize({ nothingReceived: true, transferNote: ' ' })).rejects.toThrow(
      'Belum ada item',
    )
  })

  it('dengan keduanya masuk antrean dan dikirim sebagai daftar kosong', async () => {
    const finalized = await finalize({ nothingReceived: true, transferNote: 'truk kosong' })

    const [payload] = await buildTransferPayloads(repo, [finalized!])
    expect(payload).toMatchObject({ lines: [], nothingReceived: true, note: 'truk kosong' })
  })

  it('tandanya hilang saat sesi dibuka lagi', async () => {
    await finalize({ nothingReceived: true, transferNote: 'truk kosong' })
    await repo.reopenSession(sessionId, 'Dokumen diubah', 'TRANSFER_CHANGED')

    expect((await repo.getSession(sessionId))?.nothingReceived).toBeUndefined()
  })
})
