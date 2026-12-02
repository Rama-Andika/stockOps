import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb } from '~/server/db/client'
import { syncPush } from '~/server/services/sync-service'
import { computeFingerprint } from '~/server/crypto/credentials'
import type { PushInput, ReceiveSessionInput } from '~/core/contracts/schemas'
import { CREDENTIALS, FIXTURE, countRows, makeSessionPayload, queryRows, seedAll } from './helpers'

const NOW = () => new Date('2025-10-26T00:00:00')

/** More lines than two chunks of 500, so the split into chunks is really exercised. */
const LINES = 1203

function pushOfManyLines(): PushInput {
  const items = Array.from({ length: LINES }, (_, index) => ({
    clientLineId: `line-${index + 1}`,
    purchaseItemId: FIXTURE.purchaseItem.PI1,
    itemMasterId: FIXTURE.item.I1,
    // The qty differs per line, so a row that lands in the wrong place cannot go unnoticed.
    qty: (index % 7) + 1,
    uomPurchaseId: FIXTURE.uom.KARTON,
    uomId: FIXTURE.uom.PCS,
    convQty: 12,
    convFound: true,
  }))
  return {
    deviceId: 'device-many',
    sessions: [makeSessionPayload({ items }) as unknown as ReceiveSessionInput],
    credentials: [
      {
        userId: FIXTURE.user.ACTIVE,
        loginId: CREDENTIALS.ACTIVE.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
      },
    ],
  }
}

describe('sync-service: a session with many lines', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('stores every line, in the order the device sent them', async () => {
    const answer = await syncPush(pushOfManyLines(), { now: NOW })
    const result = answer.results[0]!
    expect(result.status).toBe('SYNCED')
    expect(result.lines).toHaveLength(LINES)
    expect(await countRows('pos_receive_item')).toBe(LINES)

    const stored = await queryRows<{ qty: string }>(
      sql`SELECT qty FROM pos_receive_item ORDER BY receive_item_id`,
    )
    expect(stored.map((row) => Number(row.qty))).toEqual(
      Array.from({ length: LINES }, (_, index) => (index % 7) + 1),
    )
  }, 120_000)

  it('answers a replay with the same lines in the same order', async () => {
    await syncPush(pushOfManyLines(), { now: NOW })
    const replay = (await syncPush(pushOfManyLines(), { now: NOW })).results[0]!

    expect(replay.code).toBe('IDEMPOTENT_REPLAY')
    expect(replay.lines).toHaveLength(LINES)
    // The replay pairs a stored row with a line of the payload by position, so the position of
    // every row must be the position the device sent it in.
    expect(replay.lines.map((line) => line.sessionQty)).toEqual(
      Array.from({ length: LINES }, (_, index) => (index % 7) + 1),
    )
    expect(await countRows('pos_receive_item')).toBe(LINES)
  }, 120_000)
})
