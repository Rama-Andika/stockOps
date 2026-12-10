import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository } from '~/data/local-repo'
import { buildPayloads } from '~/features/sync/engine'

let db: StockOpsDb
let repo: LocalRepository

const LINE = {
  barcode: null,
  uomPurchaseId: 'U-KRT',
  uomId: 'U-PCS',
  convQty: 12,
  convFound: true,
}

async function seedLocal(target: LocalRepository): Promise<void> {
  await target.upsertUnits([
    { uomId: 'U-PCS', unit: 'PCS' },
    { uomId: 'U-KRT', unit: 'KARTON' },
  ])
  await target.upsertVendors([{ vendorId: 'V1', code: '101', name: 'Vendor A', dueDate: '30' }])
  await target.upsertItems(
    ['I1', 'I2', 'I3'].map((id, index) => ({
      itemMasterId: id,
      code: `4800000${index + 1}`,
      barcode: `2200177${index + 1}`,
      barcode2: null,
      barcode3: null,
      name: `Item ${index + 1}`,
      uomStockId: 'U-PCS',
      uomPurchaseId: 'U-KRT',
    })),
  )
  await target.upsertPurchases([
    {
      purchaseId: 'P1',
      number: 'PO10250001',
      status: 'CHECKED',
      vendorId: 'V1',
      vendorName: 'Vendor A',
      locationId: '101',
      userId: '1200001',
      companyId: '0',
      purchDate: '2025-10-25 00:00:00',
      totalAmount: '100',
    },
  ])
  // PI3 points at an item that is not in the master data of this device.
  await target.upsertPurchaseItems([
    {
      purchaseItemId: 'PI1',
      purchaseId: 'P1',
      itemMasterId: 'I1',
      qty: '10',
      uomId: 'U-KRT',
      receivedQty: '4',
    },
    {
      purchaseItemId: 'PI2',
      purchaseId: 'P1',
      itemMasterId: 'I2',
      qty: '5',
      uomId: 'U-KRT',
      receivedQty: '0',
    },
    {
      purchaseItemId: 'PI3',
      purchaseId: 'P1',
      itemMasterId: 'I-UNKNOWN',
      qty: '2',
      uomId: 'U-KRT',
      receivedQty: '1',
    },
  ])
}

async function newSession(): Promise<string> {
  const session = await repo.createSession({ purchaseId: 'P1', userId: '1200001', deviceId: 'D1' })
  return session.sessionId
}

const SYNCED = { receiveId: '1', number: 'IN1', overReceive: false, excessTotal: 0 }

beforeEach(async () => {
  db = new StockOpsDb(`stockops_bulk_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
  await seedLocal(repo)
  await repo.setUserLocations('U1', ['101'])
})

afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete()
})

describe('buildPayloads: no read per session', () => {
  it('reads the lines of all sessions at once and keeps them with their own session', async () => {
    const first = await newSession()
    await repo.addOrIncrementLine(first, {
      ...LINE,
      purchaseItemId: 'PI1',
      itemMasterId: 'I1',
      qty: 1,
    })
    const second = await newSession()
    await repo.addOrIncrementLine(second, {
      ...LINE,
      purchaseItemId: 'PI2',
      itemMasterId: 'I2',
      qty: 2,
    })
    const pending = await db.sessions.toArray()
    const readOneSession = vi.spyOn(repo, 'sessionItems')
    const readLineTable = vi.spyOn(db.sessionItems, 'where')

    const payloads = await buildPayloads(repo, pending)

    expect(readLineTable).toHaveBeenCalledTimes(1)
    expect(readOneSession).not.toHaveBeenCalled()
    const sent = new Map(
      payloads.map((payload) => [
        payload.sessionId,
        payload.items.map((item) => item.purchaseItemId),
      ]),
    )
    expect(sent.get(first)).toEqual(['PI1'])
    expect(sent.get(second)).toEqual(['PI2'])
  })
})

describe('LocalRepository: no read per line', () => {
  describe('getPurchaseDetail', () => {
    it('gives every line its master data, and undefined for an item the device does not have', async () => {
      const detail = await repo.getPurchaseDetail('P1', 'U1')

      expect(detail.items.map((line) => [line.purchaseItemId, line.item?.itemMasterId])).toEqual([
        ['PI1', 'I1'],
        ['PI2', 'I2'],
        ['PI3', undefined],
      ])
    })

    it('keeps the progress numbers of every line', async () => {
      const sessionId = await newSession()
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI1',
        itemMasterId: 'I1',
        qty: 3,
      })

      const detail = await repo.getPurchaseDetail('P1', 'U1')
      const pi1 = detail.items.find((line) => line.purchaseItemId === 'PI1')

      expect(pi1?.serverReceivedQty).toBe(4)
      expect(pi1?.localPendingQty).toBe(3)
      expect(pi1?.totalReceivedQty).toBe(7)
      expect(detail.progress.orderedTotal).toBe(17)
    })

    it('reads the PO lines once and does not read the master data line by line', async () => {
      const readLines = vi.spyOn(repo, 'getPurchaseItems')
      const readOneMaster = vi.spyOn(repo, 'getItemMaster')

      await repo.getPurchaseDetail('P1', 'U1')

      expect(readLines).toHaveBeenCalledTimes(1)
      expect(readOneMaster).not.toHaveBeenCalled()
    })

    it('still lets getPurchaseProgress read the lines itself when it is called alone', async () => {
      const progress = await repo.getPurchaseProgress('P1')
      expect(progress.items.size).toBe(3)
    })
  })

  describe('markSynced', () => {
    it('adds the session qty to the received qty of every PO line, and no other', async () => {
      const sessionId = await newSession()
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI1',
        itemMasterId: 'I1',
        qty: 3,
      })
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI2',
        itemMasterId: 'I2',
        qty: 1.5,
      })

      await repo.markSynced(sessionId, SYNCED)

      const lines = await repo.getPurchaseItems('P1')
      expect(lines.map((line) => [line.purchaseItemId, Number(line.receivedQty)])).toEqual([
        ['PI1', 7],
        ['PI2', 1.5],
        ['PI3', 1],
      ])
    })

    it('writes the server excess of every line it was told about', async () => {
      const sessionId = await newSession()
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI1',
        itemMasterId: 'I1',
        qty: 3,
      })
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI2',
        itemMasterId: 'I2',
        qty: 1,
      })

      await repo.markSynced(sessionId, {
        ...SYNCED,
        lines: [{ purchaseItemId: 'PI1', excess: 2.5 }],
      })

      const stored = await db.sessionItems.where('sessionId').equals(sessionId).toArray()
      const excess = new Map(stored.map((line) => [line.purchaseItemId, line.serverExcess]))
      expect(excess.get('PI1')).toBe(2.5)
      expect(excess.get('PI2')).toBeUndefined()
    })

    it('does not add the qty again on a replay, but still writes the server excess', async () => {
      const sessionId = await newSession()
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI1',
        itemMasterId: 'I1',
        qty: 3,
      })

      await repo.markSynced(sessionId, {
        ...SYNCED,
        replay: true,
        lines: [{ purchaseItemId: 'PI1', excess: 1 }],
      })

      const [pi1] = (await repo.getPurchaseItems('P1')).filter(
        (line) => line.purchaseItemId === 'PI1',
      )
      expect(Number(pi1?.receivedQty)).toBe(4)
      const [stored] = await db.sessionItems.where('sessionId').equals(sessionId).toArray()
      expect(stored?.serverExcess).toBe(1)
    })

    it('skips a line whose PO line is no longer on the device', async () => {
      const sessionId = await newSession()
      await repo.addOrIncrementLine(sessionId, {
        ...LINE,
        purchaseItemId: 'PI1',
        itemMasterId: 'I1',
        qty: 3,
      })
      await db.purchaseItems.delete('PI1')

      await expect(repo.markSynced(sessionId, SYNCED)).resolves.toBeUndefined()
      expect((await repo.getPurchaseItems('P1')).map((line) => line.purchaseItemId)).toEqual([
        'PI2',
        'PI3',
      ])
    })
  })

  describe('deleteSyncedSessions', () => {
    it('deletes the lines of every synced session and keeps the others', async () => {
      const first = await newSession()
      const second = await newSession()
      const open = await newSession()
      for (const id of [first, second, open]) {
        await repo.addOrIncrementLine(id, {
          ...LINE,
          purchaseItemId: 'PI1',
          itemMasterId: 'I1',
          qty: 1,
        })
      }
      await repo.markSynced(first, SYNCED)
      await repo.markSynced(second, { ...SYNCED, receiveId: '2', number: 'IN2' })

      expect(await repo.deleteSyncedSessions()).toBe(2)

      expect(await db.sessionItems.where('sessionId').equals(first).count()).toBe(0)
      expect(await db.sessionItems.where('sessionId').equals(second).count()).toBe(0)
      expect(await db.sessionItems.where('sessionId').equals(open).count()).toBe(1)
      expect(await repo.getSession(open)).toBeDefined()
    })

    it('does nothing when there is no synced session', async () => {
      await newSession()
      expect(await repo.deleteSyncedSessions()).toBe(0)
    })
  })
})
