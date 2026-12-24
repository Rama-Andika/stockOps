/**
 * How a session that is sent again is recognised. Two records point from a session to its document:
 * the `pdt_session_id` column on the document itself, and one `document_history` row whose id is
 * COMPUTED from the session id. The second one stays when the document is deleted, so a document
 * the admin removed is not written a second time. Neither depends on `note`, which the ERP rewrites.
 */

import { createHash } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import type { Database } from '~/server/db/client'
import { documentHistory } from '~/server/db/schema'
import { maxIdForApp, minIdForApp, SESSION_HISTORY_APP_IDX } from '~/core/identity/ids'

export const DOCUMENT_DELETED_MESSAGE =
  'Dokumen dari sesi ini sudah dihapus admin di ERP. Tidak dibuat ulang.'

export function documentCanceledMessage(number: string | null): string {
  return `Dokumen ${number ?? ''} dari sesi ini sudah dibatalkan admin di ERP. Tidak dibuat ulang.`
}

/** The id of the history row of a session: always the same for the same session id. */
export function sessionHistoryId(sessionId: string): bigint {
  const first = minIdForApp(SESSION_HISTORY_APP_IDX)
  const width = maxIdForApp(SESSION_HISTORY_APP_IDX) - first + 1n
  const digest = createHash('sha256').update(sessionId).digest()
  return first + (digest.readBigUInt64BE(0) % width)
}

/** Session id → id of the document its history row points at, for the sessions that have one. */
export async function findSessionRefs(
  db: Database,
  sessionIds: readonly string[],
): Promise<Map<string, bigint>> {
  const found = new Map<string, bigint>()
  if (sessionIds.length === 0) return found
  const byHistoryId = new Map(sessionIds.map((id) => [sessionHistoryId(id), id]))
  const rows = await db
    .select({ id: documentHistory.documentHistoryId, refId: documentHistory.refId })
    .from(documentHistory)
    .where(inArray(documentHistory.documentHistoryId, [...byHistoryId.keys()]))
  for (const row of rows) {
    const sessionId = byHistoryId.get(row.id)
    if (sessionId !== undefined) found.set(sessionId, row.refId ?? 0n)
  }
  return found
}
