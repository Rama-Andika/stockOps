import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb } from '~/server/db/client'
import { captureLogs } from '~/server/logging/logger-core'
import { syncPush } from '~/server/services/sync-service'
import { computeFingerprint } from '~/server/crypto/credentials'
import type { PushInput, ReceiveSessionInput } from '~/core/contracts/schemas'
import { CREDENTIALS, FIXTURE, countRows, makeSessionPayload, queryRows, seedAll } from './helpers'

const NOW = () => new Date('2025-10-26T00:00:00')

/** One push from one device, carrying one session that no other push carries. */
function pushOf(index: number): PushInput {
  const sessionId = `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, '0')}`
  return {
    deviceId: `device-${index}`,
    sessions: [makeSessionPayload({ sessionId }) as unknown as ReceiveSessionInput],
    credentials: [
      {
        userId: FIXTURE.user.ACTIVE,
        loginId: CREDENTIALS.ACTIVE.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
      },
    ],
  }
}

describe('sync-service: many pushes at the same moment', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  // Before the session queue, 8 pushes at once took 20 seconds and half failed with SERVER_ERROR,
  // and 12 at once failed completely: every pool connection was held by a session that waited for
  // one more. With the queue they all go through, one after the other.
  it('stores every session of 12 simultaneous pushes, with no failure and no gap in the numbers', async () => {
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, index) => syncPush(pushOf(index + 1), { now: NOW })),
    )

    const results = answers.flatMap((answer) => answer.results)
    expect(results).toHaveLength(12)
    expect(results.map((result) => `${result.status}/${result.code}`)).toEqual(
      Array.from({ length: 12 }, () => 'SYNCED/OK'),
    )
    expect(await countRows('pos_receive')).toBe(12)

    const numbers = await queryRows<{ number: string }>(
      sql`SELECT number FROM pos_receive ORDER BY counter`,
    )
    expect(numbers.map((row) => row.number)).toEqual(
      Array.from({ length: 12 }, (_, index) => `IN1025${String(index + 1).padStart(4, '0')}`),
    )
  }, 60_000)

  it('writes the duration and the waiting time of a push in its log line', async () => {
    const capture = captureLogs()
    try {
      await Promise.all(
        Array.from({ length: 5 }, (_, index) => syncPush(pushOf(index + 1), { now: NOW })),
      )
      const lines = capture.entries().filter((entry) => entry.msg === 'push selesai')
      expect(lines).toHaveLength(5)
      for (const line of lines) {
        expect(typeof line.durationMs).toBe('number')
        expect(typeof line.waitedMs).toBe('number')
        expect(line.durationMs as number).toBeGreaterThanOrEqual(line.waitedMs as number)
      }
    } finally {
      capture.stop()
    }
  }, 60_000)
})
