import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, getPool } from '~/server/db/client'
import { resetPdtColumnsCache } from '~/server/db/pdt-columns'
import { computeFingerprint } from '~/server/crypto/credentials'
import { syncPush } from '~/server/services/sync-service'
import type { PushInput } from '~/core/contracts/schemas'
// @ts-expect-error - ESM script without TypeScript declarations
import { ensurePdtColumns } from '../../scripts/lib/pdt-columns.mjs'
import { CREDENTIALS, FIXTURE, countRows, makeSessionPayload, seedAll } from './helpers'

async function withConnection<T>(run: (connection: unknown) => Promise<T>): Promise<T> {
  const connection = await getPool().getConnection()
  try {
    return await run(connection)
  } finally {
    connection.release()
  }
}

const push = () =>
  syncPush(
    {
      deviceId: 'device-test-1',
      sessions: [makeSessionPayload()],
      credentials: [
        {
          userId: FIXTURE.user.ACTIVE,
          loginId: CREDENTIALS.ACTIVE.loginId,
          fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
        },
      ],
    } as unknown as PushInput,
    { now: () => new Date('2025-10-26T00:00:00') },
  )

describe('kolom StockOps belum terpasang', () => {
  beforeEach(async () => {
    await seedAll()
  })

  // The other test files need the columns: put them back whatever happened.
  afterEach(async () => {
    await withConnection(ensurePdtColumns)
    resetPdtColumnsCache()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('pengiriman ditahan tanpa menulis apa pun, lalu jalan setelah kolom dipasang', async () => {
    await getPool().query(
      'ALTER TABLE pos_receive DROP INDEX uq_stockops_receive_session, DROP COLUMN pdt_session_id',
    )
    resetPdtColumnsCache()

    expect((await push()).results[0]).toMatchObject({ status: 'FAILED', code: 'SCHEMA_NOT_READY' })
    expect(await countRows('pos_receive')).toBe(0)

    expect(await withConnection(ensurePdtColumns)).toHaveLength(2)
    expect(await withConnection(ensurePdtColumns)).toEqual([])

    expect((await push()).results[0]?.status).toBe('SYNCED')
  })
})
