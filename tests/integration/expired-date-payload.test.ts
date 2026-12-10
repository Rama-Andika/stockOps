import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository, type NewLineInput } from '~/data/local-repo'
import { buildSessionPayload } from '~/features/sync/engine'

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

const PURCHASE = { vendorId: 'V1', locationId: 'L1', companyId: '0' }

beforeEach(() => {
  db = new StockOpsDb(`stockops_expired_payload_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
})

afterEach(async () => {
  await db.delete()
})

describe('buildSessionPayload — tanggal kedaluwarsa', () => {
  it('meneruskan tiga keadaan apa adanya: tanggal, null, dan field tidak ada', async () => {
    const session = await repo.createSession({
      purchaseId: 'P1',
      userId: '1200001',
      deviceId: 'D1',
      receiveDate: '2026-12-09 08:00:00',
    })
    const first = await repo.addOrIncrementLine(session.sessionId, newLine('PI1'))
    const second = await repo.addOrIncrementLine(session.sessionId, newLine('PI2'))
    const third = await repo.addOrIncrementLine(session.sessionId, newLine('PI3'))
    await repo.setLineExpiredDate(first.lineId, '2027-08-15')
    await repo.setLineExpiredDate(second.lineId, null)
    // `third` is left alone: its expiredDate stays undefined.
    const lines = await repo.sessionItems(session.sessionId)

    const payload = buildSessionPayload(
      (await repo.getSession(session.sessionId))!,
      lines,
      PURCHASE,
    )

    const byClientId = new Map(payload.items.map((item) => [item.clientLineId, item]))
    expect(byClientId.get(first.lineId)?.expiredDate).toBe('2027-08-15')
    expect(byClientId.get(second.lineId)?.expiredDate).toBeNull()
    expect(byClientId.get(third.lineId)?.expiredDate).toBeUndefined()

    // JSON is what actually travels: `undefined` must vanish, `null` must stay.
    const wire = JSON.parse(JSON.stringify(payload)) as { items: Record<string, unknown>[] }
    const wireThird = wire.items.find((item) => item.clientLineId === third.lineId)
    expect(wireThird && 'expiredDate' in wireThird).toBe(false)
    const wireSecond = wire.items.find((item) => item.clientLineId === second.lineId)
    expect(wireSecond?.expiredDate).toBeNull()
  })
})
