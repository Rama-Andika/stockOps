import { createServerFn } from '@tanstack/react-start'
import { sql } from 'drizzle-orm'
import {
  overReceiveWorklistInputSchema,
  pushInputSchema,
  transferPushInputSchema,
} from '~/core/contracts/schemas'
import { getDb } from '~/server/db/client'
import { currentRequestId } from '~/server/logging/log-context'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { overReceiveWorklist } from '~/server/services/over-receive-worklist'
import { resolvePullScope } from '~/server/services/pull-service'
import { syncPush } from '~/server/services/sync-service'
import { syncTransferPush } from '~/server/services/transfer-sync-service'

/**
 * Pushes finalized sessions into the central database. Device authorization is checked inside
 * syncPush rather than here, because it also needs the credentials to decide per session.
 */
export const syncPushFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => pushInputSchema.parse(data))
  .handler(async ({ data }) => {
    try {
      const result = await syncPush(data)
      // The id every server log line of this push carries; the device keeps it in its diagnostics.
      return { ...result, requestId: currentRequestId() }
    } catch (error) {
      // Per-session errors are already handled inside syncPush; this only catches
      // failures before the session loop (e.g. database unreachable).
      createLogger('sync').error({ err: error, fn: 'syncPushFn' }, 'push gagal')
      throw new Error(
        withReference('Server gagal memproses sinkronisasi. Coba lagi beberapa saat lagi.', error),
      )
    }
  })

/** Receives finalized transfer sessions. Device authorization is checked inside the service. */
export const transferPushFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => transferPushInputSchema.parse(data))
  .handler(async ({ data }) => {
    try {
      const result = await syncTransferPush(data)
      return { ...result, requestId: currentRequestId() }
    } catch (error) {
      createLogger('sync').error({ err: error, fn: 'transferPushFn' }, 'push transfer gagal')
      throw new Error(
        withReference('Server gagal memproses sinkronisasi. Coba lagi beberapa saat lagi.', error),
      )
    }
  })

/**
 * The lines flagged as over-receive, which admin works through to approve or correct. Used
 * for verification and demos from here; the admin website has its own view of the same data.
 * Reads ERP data, so it demands a still-valid cached credential, and shows only the locations
 * of the users whose credentials were sent.
 */
export const overReceiveWorklistFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => overReceiveWorklistInputSchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    try {
      const scope = await resolvePullScope(data.credentials)
      return await overReceiveWorklist(scope, getDb(), data.limit)
    } catch (error) {
      // The "not authenticated" message is meant for the user; anything else is
      // internal (SQL, host) and stays in the server log only.
      if (error instanceof Error && error.message === UNAUTHORIZED_MESSAGE) throw error
      createLogger('sync').error({ err: error, fn: 'overReceiveWorklistFn' }, 'worklist gagal')
      throw new Error(
        withReference('Server gagal menyiapkan data. Coba lagi beberapa saat lagi.', error),
      )
    }
  })

/** Database connection health check. Deliberately returns no configuration details. */
export const healthFn = createServerFn({ method: 'GET' }).handler(async () => {
  try {
    await getDb().execute(sql`SELECT 1 AS ok`)
  } catch (error) {
    createLogger('health').error({ err: error }, 'database tidak dapat dijangkau')
    throw new Error(withReference('Database tidak dapat dijangkau.', error))
  }
  return {
    ok: true,
    serverTime: new Date().toISOString(),
  }
})
