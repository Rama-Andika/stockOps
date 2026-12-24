/**
 * What the two push paths (purchase orders and transfers) do in exactly the same way. Only the
 * identical parts live here: the two paths write different documents and stay separate.
 */

import type { Database } from '~/server/db/client'
import { documentHistory } from '~/server/db/schema'
import { createLogger } from '~/server/logging/logger'
import { checkCredentialRevocations, UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { IdGenerator } from '~/core/identity/ids'
import { dec2 } from '~/core/money/num'
import { SCHEMA_NOT_READY_CODE } from '~/core/contracts/constants'
import type { CredentialFingerprint, PushResult, SyncSessionResult } from '~/core/contracts/schemas'

/** The answer for a session that was not stored. */
export function failedResult(
  sessionId: string,
  code: NonNullable<SyncSessionResult['code']>,
  message: string,
): SyncSessionResult {
  return {
    sessionId,
    status: 'FAILED',
    receiveId: null,
    number: null,
    overReceive: false,
    excessTotal: 0,
    lines: [],
    code,
    message,
  }
}

/** Total over-received qty of one document, rounded like every other qty. */
export function sumExcess(lines: ReadonlyArray<{ excess: number }>): number {
  return dec2(lines.reduce((total, line) => total + line.excess, 0))
}

/**
 * Revocation check for every credential cached on the device, then device authentication: at least
 * one of them must still be valid. Sessions of a user whose own credential was revoked are still
 * accepted (the goods were physically received), as long as the device itself is trusted.
 * `refusal` is the complete answer to send when the device is not trusted, otherwise null.
 */
export async function authorizeDevice(
  input: {
    deviceId: string
    credentials: CredentialFingerprint[]
    sessions: ReadonlyArray<{ sessionId: string }>
  },
  db: Database,
): Promise<{ revoked: PushResult['revoked']; refusal: PushResult | null }> {
  const revoked = await checkCredentialRevocations(input.credentials, db)
  const revokedIds = new Set(revoked.map((entry) => entry.userId))
  if (input.credentials.some((credential) => !revokedIds.has(credential.userId))) {
    return { revoked, refusal: null }
  }
  createLogger('sync').warn(
    { deviceId: input.deviceId, sessions: input.sessions.length },
    'perangkat tidak berwenang',
  )
  return {
    revoked,
    refusal: {
      results: input.sessions.map((session) =>
        failedResult(session.sessionId, 'UNAUTHORIZED', UNAUTHORIZED_MESSAGE),
      ),
      revoked,
      serverTime: new Date().toISOString(),
    },
  }
}

/**
 * The answer while the StockOps columns are missing: nothing may be written, because a document
 * without its session id could be written a second time.
 */
export function schemaRefusal(
  sessions: ReadonlyArray<{ sessionId: string }>,
  revoked: PushResult['revoked'],
): PushResult {
  createLogger('sync').error({ sessions: sessions.length }, 'kolom StockOps belum terpasang')
  return {
    results: sessions.map((session) =>
      failedResult(
        session.sessionId,
        SCHEMA_NOT_READY_CODE,
        'Server belum siap menerima dokumen. Hubungi admin; dokumen tetap tersimpan di perangkat.',
      ),
    ),
    revoked,
    serverTime: new Date().toISOString(),
  }
}

// One generator per process and app index for `document_history`, shared by both push paths: two
// generators on the same index could mint the same id in the same millisecond.
const historyGenerators = new Map<number, IdGenerator>()

/**
 * One line in the ERP's document history, so an admin sees that a device touched the document.
 * `id` is given for the one row that also records which session wrote the document.
 */
export async function writeDocumentHistory(
  db: Database,
  appIdx: number,
  entry: { type: number; userId: bigint; description: string; refId: bigint; date: string },
  id?: bigint,
): Promise<void> {
  let generator = historyGenerators.get(appIdx)
  if (!generator) {
    generator = new IdGenerator(appIdx)
    historyGenerators.set(appIdx, generator)
  }
  await db.insert(documentHistory).values({
    documentHistoryId: id ?? generator.next(),
    employeeId: BigInt(0),
    ...entry,
  })
}
