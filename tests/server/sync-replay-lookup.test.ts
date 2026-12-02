import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { composeId, maxIdForApp } from '~/core/identity/ids'
import { findExistingReceive, findExistingReceives, syncPush } from '~/server/services/sync-service'
import { computeFingerprint } from '~/server/crypto/credentials'
import type { PushInput, ReceiveSessionInput } from '~/core/contracts/schemas'
import { CREDENTIALS, FIXTURE, countRows, makeSessionPayload, queryRows, seedAll } from './helpers'

const NOW = () => new Date('2025-10-26T00:00:00')
const PDT_APP_IDX = 2

const S1 = 'session-aaaa-0001'
const S2 = 'session-aaaa-0002'
const S3 = 'session-aaaa-0003'
const S4 = 'session-aaaa-0004'

function session(sessionId: string): ReceiveSessionInput {
  return makeSessionPayload({ sessionId }) as unknown as ReceiveSessionInput
}

function pushOf(sessionIds: string[], deviceId = 'device-lookup'): PushInput {
  return {
    deviceId,
    sessions: sessionIds.map(session),
    credentials: [
      {
        userId: FIXTURE.user.ACTIVE,
        loginId: CREDENTIALS.ACTIVE.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
      },
    ],
  }
}

describe('sync-service: finding sessions that are already stored', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  describe('findExistingReceives (one lookup for a whole push)', () => {
    it('returns exactly the stored sessions among the ones asked for', async () => {
      await syncPush(pushOf([S1, S2, S3]), { now: NOW })

      const found = await findExistingReceives(getDb(), [S1, S3, S4], PDT_APP_IDX)

      expect([...found.keys()].sort()).toEqual([S1, S3])
      const stored = await queryRows<{ receive_id: string; number: string; note: string }>(
        sql`SELECT receive_id, number, note FROM pos_receive WHERE note LIKE ${`%${S3};%`}`,
      )
      expect(String(found.get(S3)?.receiveId)).toBe(stored[0]?.receive_id)
      expect(found.get(S3)?.number).toBe(stored[0]?.number)
    })

    it('answers an empty list with an empty answer, without asking the database', async () => {
      const found = await findExistingReceives(getDb(), [], PDT_APP_IDX)
      expect(found.size).toBe(0)
    })

    it('does not mistake an id for a longer one that starts with it', async () => {
      await syncPush(pushOf([S1]), { now: NOW })
      const found = await findExistingReceives(getDb(), [S1.slice(0, -1)], PDT_APP_IDX)
      expect(found.size).toBe(0)
    })

    it('treats % and _ as plain characters', async () => {
      await syncPush(pushOf([S1]), { now: NOW })
      expect((await findExistingReceives(getDb(), ['%'], PDT_APP_IDX)).size).toBe(0)
      expect((await findExistingReceives(getDb(), ['session-aaaa-000_'], PDT_APP_IDX)).size).toBe(0)
      expect((await findExistingReceives(getDb(), ['%-aaaa-%'], PDT_APP_IDX)).size).toBe(0)
    })

    it('copes with the longest push the server accepts', async () => {
      await syncPush(pushOf([S2]), { now: NOW })
      const ids = Array.from(
        { length: 200 },
        (_, i) => `unknown-session-${String(i).padStart(4, '0')}`,
      )
      ids[137] = S2
      const found = await findExistingReceives(getDb(), ids, PDT_APP_IDX)
      expect([...found.keys()]).toEqual([S2])
    })
  })

  describe('findExistingReceive with a floor', () => {
    it('finds a document at or above the floor, and not one below it', async () => {
      await syncPush(pushOf([S1]), { now: NOW })
      const [row] = await queryRows<{ receive_id: string }>(sql`SELECT receive_id FROM pos_receive`)
      const id = BigInt(row!.receive_id)

      const below = await findExistingReceive(getDb(), S1, PDT_APP_IDX, id)
      expect(below?.receiveId).toBe(id)
      const above = await findExistingReceive(getDb(), S1, PDT_APP_IDX, id + 1n)
      expect(above).toBeNull()
    })

    it('uses the whole PDT range when no floor is given', async () => {
      await syncPush(pushOf([S1]), { now: NOW })
      expect(await findExistingReceive(getDb(), S1, PDT_APP_IDX)).not.toBeNull()
    })

    it('gives a floor from a time that lies below the ids minted now', () => {
      const floor = composeId(PDT_APP_IDX, Date.now() - 5 * 60_000, 0)
      const idNow = composeId(PDT_APP_IDX, Date.now(), 9)
      expect(floor < idNow).toBe(true)
      expect(idNow <= maxIdForApp(PDT_APP_IDX)).toBe(true)
    })
  })

  describe('syncPush: replays and duplicates', () => {
    it('replays the stored sessions of a later push and stores only the new one', async () => {
      await syncPush(pushOf([S1, S2, S3]), { now: NOW })

      const answer = await syncPush(pushOf([S1, S2, S4]), { now: NOW })

      expect(answer.results.map((r) => `${r.sessionId}:${r.code}`)).toEqual([
        `${S1}:IDEMPOTENT_REPLAY`,
        `${S2}:IDEMPOTENT_REPLAY`,
        `${S4}:OK`,
      ])
      expect(await countRows('pos_receive')).toBe(4)
    })

    it('stores a session once when two pushes of it run at the same moment', async () => {
      const [first, second] = await Promise.all([
        syncPush(pushOf([S1], 'device-a'), { now: NOW }),
        syncPush(pushOf([S1], 'device-b'), { now: NOW }),
      ])

      const codes = [first.results[0]?.code, second.results[0]?.code].sort()
      expect(codes).toEqual(['IDEMPOTENT_REPLAY', 'OK'])
      expect(await countRows('pos_receive')).toBe(1)
    })

    it('stores a session once when one push carries it twice', async () => {
      const answer = await syncPush(pushOf([S1, S1]), { now: NOW })

      expect(answer.results.map((r) => r.code)).toEqual(['OK', 'IDEMPOTENT_REPLAY'])
      expect(await countRows('pos_receive')).toBe(1)
    })
  })

  describe('syncPush: qty already received', () => {
    async function insertAdminReceiptLine(
      purchaseItemId: string,
      itemMasterId: string,
      qty: number,
    ) {
      await getDb().execute(sql`
        INSERT INTO pos_receive_item
          (receive_item_id, receive_id, purchase_item_id, item_master_id, qty, uom_id, uom_purchase_id, qty_purchase, conv_unit)
        VALUES
          (1441151880758558721, 1441151880758558720, ${purchaseItemId}, ${itemMasterId}, ${qty}, ${FIXTURE.uom.PCS}, ${FIXTURE.uom.KARTON}, ${qty * 12}, 12)
      `)
    }

    it('counts what another document already received for the same PO line and item', async () => {
      await insertAdminReceiptLine(FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 8)

      // The PO line orders 10; 8 are in, so receiving 6 more is an over-receive of 4.
      const answer = await syncPush(pushOf([S1]), { now: NOW })
      const line = answer.results[0]?.lines[0]

      expect(line?.previousQty).toBe(8)
      expect(line?.newTotal).toBe(14)
      expect(line?.overReceive).toBe(true)
      expect(line?.excess).toBe(4)
    })

    // Documents the assumption written next to the query: a receipt line is matched by its PO line
    // AND by its item. A line that points at the PO line with another item is NOT counted. The
    // owner checks on the real data that no such line exists.
    it('does not count a receipt line whose item differs from the item of its PO line', async () => {
      await insertAdminReceiptLine(FIXTURE.purchaseItem.PI1, FIXTURE.item.I2, 8)

      const answer = await syncPush(pushOf([S1]), { now: NOW })

      expect(answer.results[0]?.lines[0]?.previousQty).toBe(0)
    })
  })
})
