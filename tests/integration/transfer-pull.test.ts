import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { checkCredentialsWithAccess, loginOnline } from '~/server/services/auth-service'
import { pullForDevice } from '~/server/services/pull-service'
import { syncPush } from '~/server/services/sync-service'
import { syncTransferPush } from '~/server/services/transfer-sync-service'
import { computeFingerprint } from '~/server/crypto/credentials'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository } from '~/data/local-repo'
import { pullAllData, refreshPurchases, syncOutbox } from '~/features/sync/engine'
import type { SyncTransport } from '~/features/sync/transport'
import { toTransferDocuments } from '~/features/sync/transfer-rows'
import { CREDENTIALS, FIXTURE, TRANSFER, seedAll, seedTransfer } from '../server/helpers'

const transport: SyncTransport = {
  login: (input) => loginOnline(input),
  checkCredentials: (input) => checkCredentialsWithAccess(input.credentials),
  pull: (input) => pullForDevice(input),
  push: (input) => syncPush(input),
  pushTransfers: (input) => syncTransferPush(input),
}

let db: StockOpsDb
let repo: LocalRepository

beforeEach(async () => {
  await seedAll()
  await seedTransfer()
  db = new StockOpsDb(`stockops_trfpull_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
  await repo.saveCredential({
    key: `d:${FIXTURE.user.ACTIVE}`,
    deviceId: 'd',
    userId: FIXTURE.user.ACTIVE,
    loginId: CREDENTIALS.ACTIVE.loginId,
    fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
    fullName: 'A',
    companyId: '0',
    salt: 's',
    passwordHash: 'h',
    iterations: 1000,
    lastOnlineLoginAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  })
})

afterEach(async () => {
  await db.delete()
})

afterAll(async () => {
  await closeDb()
})

/** Starts a session on the seeded transfer, counts `qty` of each given item and finalizes it. */
async function countAndFinalize(counts: Record<string, number>): Promise<string> {
  const session = await repo.createSession({
    purchaseId: TRANSFER.id,
    userId: FIXTURE.user.ACTIVE,
    deviceId: 'd',
  })
  for (const [itemMasterId, qty] of Object.entries(counts)) {
    await repo.addOrIncrementLine(session.sessionId, {
      purchaseItemId: `${TRANSFER.id}:${itemMasterId}`,
      itemMasterId,
      barcode: null,
      qty,
      uomPurchaseId: FIXTURE.uom.PCS,
      uomId: FIXTURE.uom.PCS,
      convQty: 1,
      convFound: true,
    })
  }
  await repo.finalizeSession(session.sessionId, {
    invoiceNumber: '',
    doNumber: '',
    receiveDate: session.receiveDate,
    transferNote: ' kurang 2 ',
  })
  return session.sessionId
}

describe('kirim penerimaan transfer', () => {
  beforeEach(async () => {
    await pullAllData(repo, transport)
  })

  it('finalisasi menyimpan isi dokumen saat itu, lalu sync menerimanya', async () => {
    const sessionId = await countAndFinalize({ [FIXTURE.item.I1]: 12, [FIXTURE.item.I2]: 5 })
    expect(await repo.getSession(sessionId)).toMatchObject({
      kind: 'TRANSFER',
      transferNote: 'kurang 2',
      expected: [
        { itemMasterId: FIXTURE.item.I1, qty: 10 },
        { itemMasterId: FIXTURE.item.I2, qty: 5 },
      ],
    })

    const outcome = await syncOutbox(repo, transport)

    expect(outcome).toMatchObject({ attempted: 1, synced: 1, failed: 0 })
    expect(await repo.getSession(sessionId)).toMatchObject({
      status: 'SYNCED',
      number: TRANSFER.number,
      excessTotal: 2,
    })
    // By item, not by position: the lines come back in the order of their random ids.
    const counted = await repo.sessionItems(sessionId)
    expect(
      Object.fromEntries(counted.map((line) => [line.itemMasterId, line.serverExcess])),
    ).toEqual({ [FIXTURE.item.I1]: 2, [FIXTURE.item.I2]: 0 })
    const listed = await repo.listPurchaseSummaries(FIXTURE.user.ACTIVE)
    expect(listed.map((row) => row.purchaseId)).not.toContain(TRANSFER.id)
  })

  it('dokumen diubah admin: sesi kembali RUNNING dengan hasil scan utuh', async () => {
    const sessionId = await countAndFinalize({ [FIXTURE.item.I1]: 10, [FIXTURE.item.I2]: 5 })
    await getDb().execute(sql`UPDATE pos_transfer_item SET qty = 11 WHERE qty = 10`)

    await syncOutbox(repo, transport)

    expect(await repo.getSession(sessionId)).toMatchObject({
      status: 'RUNNING',
      failureCode: 'TRANSFER_CHANGED',
      finalizedAt: null,
    })
    expect(await repo.sessionItems(sessionId)).toHaveLength(2)
  })

  it('barang dihapus admin: tidak bisa dikirim ulang sampai barisnya dihapus', async () => {
    const sessionId = await countAndFinalize({ [FIXTURE.item.I1]: 10, [FIXTURE.item.I2]: 5 })
    const removed = BigInt(FIXTURE.item.I2)
    await getDb().execute(sql`DELETE FROM pos_transfer_item WHERE item_master_id = ${removed}`)
    await getDb().execute(sql`DELETE FROM pos_stock WHERE item_master_id = ${removed}`)
    await syncOutbox(repo, transport)
    await refreshPurchases(repo, transport)
    const session = (await repo.getSession(sessionId))!
    const again = {
      invoiceNumber: '',
      doNumber: '',
      receiveDate: session.receiveDate,
    }

    await expect(repo.finalizeSession(sessionId, again)).rejects.toThrow('Hapus barisnya')
    const stray = (await repo.sessionItems(sessionId)).find(
      (line) => line.itemMasterId === FIXTURE.item.I2,
    )!
    await repo.removeLine(stray.lineId)
    await repo.finalizeSession(sessionId, again)

    expect(await syncOutbox(repo, transport)).toMatchObject({ synced: 1 })
  })

  it('sudah diterima perangkat lain: sesi ditolak permanen', async () => {
    const sessionId = await countAndFinalize({ [FIXTURE.item.I1]: 10 })
    await getDb().execute(sql`UPDATE pos_transfer SET status = 'APPROVED'`)

    await syncOutbox(repo, transport)

    expect(await repo.getSession(sessionId)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'TRANSFER_CLOSED',
    })
  })

  it('stok transit tidak lengkap: tetap di antrean, sync otomatis menunggu jeda', async () => {
    const sessionId = await countAndFinalize({ [FIXTURE.item.I1]: 10, [FIXTURE.item.I2]: 5 })
    await getDb().execute(sql`DELETE FROM pos_stock WHERE in_out = 1`)

    await syncOutbox(repo, transport)

    expect(await repo.getSession(sessionId)).toMatchObject({
      status: 'FAILED',
      failureCode: 'TRANSFER_BLOCKED',
    })
    expect(await syncOutbox(repo, transport, { respectAccessBackoff: true })).toMatchObject({
      attempted: 0,
    })
    expect(await syncOutbox(repo, transport)).toMatchObject({ attempted: 1 })
  })

  it('tidak bisa difinalisasi bila dokumennya sudah hilang dari perangkat', async () => {
    await getDb().execute(sql`UPDATE pos_transfer SET status = 'CANCELED'`)
    const session = await repo.createSession({
      purchaseId: TRANSFER.id,
      userId: FIXTURE.user.ACTIVE,
      deviceId: 'd',
    })
    await refreshPurchases(repo, transport)

    await expect(
      repo.finalizeSession(session.sessionId, {
        invoiceNumber: '',
        doNumber: '',
        receiveDate: session.receiveDate,
      }),
    ).rejects.toThrow('tidak ada di perangkat')
    expect((await repo.getSession(session.sessionId))?.status).toBe('RUNNING')
  })
})

describe('unduh transfer ke perangkat', () => {
  it('menyimpan transfer di tabel PO dengan kind TRANSFER, tanpa mengubah hitungan PO', async () => {
    await pullAllData(repo, transport)

    expect(await repo.getPurchase(TRANSFER.id)).toMatchObject({
      kind: 'TRANSFER',
      locked: false,
      number: TRANSFER.number,
      vendorName: 'BALI MADOLAN',
      locationId: FIXTURE.location.L2,
    })
    const lines = await repo.getPurchaseItems(TRANSFER.id)
    expect(lines.map((line) => [line.purchaseItemId, Number(line.qty), line.uomId])).toEqual([
      [`${TRANSFER.id}:${FIXTURE.item.I1}`, 10, FIXTURE.uom.PCS],
      [`${TRANSFER.id}:${FIXTURE.item.I2}`, 5, FIXTURE.uom.PCS],
    ])
    expect(await repo.masterCounts()).toMatchObject({ purchases: 2, purchaseItems: 4 })
  })

  it('refresh mempertahankan transfer dan tidak melaporkannya sebagai PO dihapus', async () => {
    await pullAllData(repo, transport)
    const result = await refreshPurchases(repo, transport)

    expect(result).toMatchObject({ purchases: 2, removedCount: 0 })
    expect(await repo.getPurchase(TRANSFER.id)).toBeDefined()
  })

  it('transfer tidak disarankan sebagai "PO lain" untuk sebuah barang', async () => {
    await pullAllData(repo, transport)

    const found = await repo.findPurchasesWithItem(FIXTURE.item.I2, 'x', FIXTURE.user.ACTIVE)

    expect(found.rows.map((row) => row.purchaseId)).not.toContain(TRANSFER.id)
  })

  it('beberapa baris barang yang sama dijumlahkan jadi satu', () => {
    const item = { transferId: '1', itemMasterId: '9', uomId: 'u' }
    const { purchaseItems } = toTransferDocuments(
      [],
      [
        { ...item, transferItemId: 'a', qty: '2.00' },
        { ...item, transferItemId: 'b', qty: '3.00' },
      ],
    )
    expect(purchaseItems).toEqual([
      {
        purchaseItemId: '1:9',
        purchaseId: '1',
        itemMasterId: '9',
        qty: '5',
        uomId: 'u',
        receivedQty: '0',
      },
    ])
  })
})
