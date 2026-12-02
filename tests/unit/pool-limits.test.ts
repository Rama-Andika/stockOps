import { describe, expect, it } from 'vitest'
import { DB_POOL_LIMIT } from '~/server/db/client'
import {
  CONNECTIONS_PER_SESSION,
  SYNC_MAX_CONCURRENT_SESSIONS,
} from '~/server/services/sync-service'

/** Connections that downloads and logins need while pushes run; each needs one for a moment. */
const RESERVE_FOR_OTHER_REQUESTS = 4

describe('database pool and session queue', () => {
  it('lets running sessions hold at most the pool minus a reserve for downloads and logins', () => {
    const heldByPushes = SYNC_MAX_CONCURRENT_SESSIONS * CONNECTIONS_PER_SESSION
    expect(heldByPushes).toBeLessThanOrEqual(DB_POOL_LIMIT - RESERVE_FOR_OTHER_REQUESTS)
  })

  it('lets at least one session run, so the queue can never stand still', () => {
    expect(SYNC_MAX_CONCURRENT_SESSIONS).toBeGreaterThanOrEqual(1)
    expect(CONNECTIONS_PER_SESSION).toBe(3)
  })
})
