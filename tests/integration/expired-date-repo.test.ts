import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SESSION_STATUS } from '~/core/contracts/constants'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository, type NewLineInput } from '~/data/local-repo'

let db: StockOpsDb
let repo: LocalRepository

function newLine(purchaseItemId: string): NewLineInput {
  return {
    purchaseItemId,
    itemMasterId: `I-${purchaseItemId}`,
    barcode: '22001771',
    qty: 2,
    uomPurchaseId: 'U-KRT',
    uomId: 'U-PCS',
    convQty: 12,
    convFound: true,
  }
}

async function startSession() {
  const session = await repo.createSession({
    purchaseId: 'P1',
    userId: '1200001',
    deviceId: 'D1',
    receiveDate: '2026-12-09 08:00:00',
  })
  const first = await repo.addOrIncrementLine(session.sessionId, newLine('PI1'))
  const second = await repo.addOrIncrementLine(session.sessionId, newLine('PI2'))
  return { session, first, second }
}

beforeEach(() => {
  db = new StockOpsDb(`stockops_expired_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
})

afterEach(async () => {
  await db.delete()
})

describe('tanggal kedaluwarsa pada baris sesi (Dexie)', () => {
  it('baris baru dari scan belum punya keputusan: expiredDate undefined', async () => {
    const { first } = await startSession()
    expect(first.expiredDate).toBeUndefined()
  })

  it('setLineExpiredDate menyimpan tanggal dan bisa mengosongkannya dengan null', async () => {
    const { session, first } = await startSession()

    await repo.setLineExpiredDate(first.lineId, '2027-08-15')
    expect(
      (await repo.sessionItems(session.sessionId)).find((l) => l.lineId === first.lineId),
    ).toMatchObject({ expiredDate: '2027-08-15' })

    await repo.setLineExpiredDate(first.lineId, null)
    expect(
      (await repo.sessionItems(session.sessionId)).find((l) => l.lineId === first.lineId),
    ).toMatchObject({ expiredDate: null })
  })

  it('setLineExpiredDate pada baris yang tidak ada diam saja', async () => {
    await expect(repo.setLineExpiredDate('tidak-ada', '2027-08-15')).resolves.toBeUndefined()
  })

  it('scan berikutnya untuk item yang sama menggabung qty tanpa menghapus tanggal', async () => {
    const { session, first } = await startSession()
    await repo.setLineExpiredDate(first.lineId, '2027-08-15')

    await repo.addOrIncrementLine(session.sessionId, newLine('PI1'))

    const lines = await repo.sessionItems(session.sessionId)
    const merged = lines.find((l) => l.lineId === first.lineId)
    expect(merged?.qty).toBe(4)
    expect(merged?.expiredDate).toBe('2027-08-15')
  })

  describe('applyExpiredDateToEmptyLines', () => {
    it('mengisi baris kosong (undefined dan null) dan membiarkan yang sudah bertanggal', async () => {
      const { session, first, second } = await startSession()
      const third = await repo.addOrIncrementLine(session.sessionId, newLine('PI3'))
      await repo.setLineExpiredDate(first.lineId, '2027-01-01')
      await repo.setLineExpiredDate(second.lineId, null)
      // `third` stays undefined.

      const changed = await repo.applyExpiredDateToEmptyLines(session.sessionId, '2028-02-29')

      expect(changed).toBe(2)
      const byId = new Map(
        (await repo.sessionItems(session.sessionId)).map((line) => [line.lineId, line]),
      )
      expect(byId.get(first.lineId)?.expiredDate).toBe('2027-01-01')
      expect(byId.get(second.lineId)?.expiredDate).toBe('2028-02-29')
      expect(byId.get(third.lineId)?.expiredDate).toBe('2028-02-29')
    })

    it('mengembalikan 0 dan tidak menulis apa pun bila tidak ada baris kosong', async () => {
      const { session, first, second } = await startSession()
      await repo.setLineExpiredDate(first.lineId, '2027-01-01')
      await repo.setLineExpiredDate(second.lineId, '2027-02-02')

      expect(await repo.applyExpiredDateToEmptyLines(session.sessionId, '2030-03-03')).toBe(0)
    })

    it('tidak menyentuh baris sesi lain', async () => {
      const { session } = await startSession()
      const other = await repo.createSession({
        purchaseId: 'P1',
        userId: '1200001',
        deviceId: 'D1',
      })
      const foreign = await repo.addOrIncrementLine(other.sessionId, newLine('PI1'))

      await repo.applyExpiredDateToEmptyLines(session.sessionId, '2030-03-03')

      expect(
        (await repo.sessionItems(other.sessionId)).find((l) => l.lineId === foreign.lineId)
          ?.expiredDate,
      ).toBeUndefined()
    })
  })

  describe('finalizeSession', () => {
    it('mengubah semua undefined menjadi null dan membiarkan tanggal yang sudah ada', async () => {
      const { session, first } = await startSession()
      await repo.setLineExpiredDate(first.lineId, '2027-08-15')

      await repo.finalizeSession(session.sessionId, {
        invoiceNumber: 'INV-1',
        doNumber: 'DO-1',
        receiveDate: session.receiveDate,
      })

      const lines = await repo.sessionItems(session.sessionId)
      const dates = lines.map((line) => line.expiredDate)
      expect(dates).toHaveLength(2)
      expect(dates).toContain('2027-08-15')
      expect(dates).toContain(null)
      expect(lines.every((line) => line.expiredDate !== undefined)).toBe(true)
      expect((await repo.getSession(session.sessionId))?.status).toBe(SESSION_STATUS.PENDING)
    })

    it('sesi yang tidak ada mengembalikan undefined', async () => {
      const result = await repo.finalizeSession('tidak-ada', {
        invoiceNumber: 'INV-1',
        doNumber: 'DO-1',
        receiveDate: '2026-12-09 08:00:00',
      })
      expect(result).toBeUndefined()
    })
  })
})
