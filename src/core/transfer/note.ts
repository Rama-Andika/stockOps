/**
 * Markers carried in `pos_transfer.note`, because the admin schema has no column for them.
 *
 * - `PDT|RCV` on the ORIGINAL document: which PDT session received it. This is the idempotency key:
 *   a re-sent session finds its own marker and is answered as a replay, never written twice.
 * - `PDT|RET` on the return document created for a shortage, `PDT|ADD` on the extra document created
 *   for an excess. Both carry `REF=<number of the original>` so the admin team can trace them.
 *
 * The note may already hold the sender's own text, so a marker is appended on its own line.
 */

export type TransferMarkerKind = 'RCV' | 'RET' | 'ADD'

/**
 * Carried by a return document. The admin settles those in the ERP, so no PDT may receive one.
 * The ERP removes every ";" from a form field, so a document saved on an ERP screen carries the
 * second form; every reader of a marker has to accept both.
 */
export const RETURN_MARKER = 'PDT|RET;'
export const RETURN_MARKER_STRIPPED = 'PDT|RETSESS='

export function isReturnNote(note: string | null | undefined): boolean {
  return (
    typeof note === 'string' &&
    (note.includes(RETURN_MARKER) || note.includes(RETURN_MARKER_STRIPPED))
  )
}

export function buildTransferMarker(
  kind: TransferMarkerKind,
  input: { sessionId: string; deviceId: string; userId: string; refNumber?: string },
): string {
  const ref = input.refNumber ? `;REF=${input.refNumber}` : ''
  return `PDT|${kind};SESS=${input.sessionId};DEV=${input.deviceId};USR=${input.userId}${ref}`
}

export function hasReceiveMarker(note: string | null | undefined, sessionId: string): boolean {
  return (
    typeof note === 'string' &&
    (note.includes(`PDT|RCV;SESS=${sessionId};`) || note.includes(`PDT|RCVSESS=${sessionId}DEV=`))
  )
}

/**
 * `pos_transfer.note` is latin1. On a server in strict mode a character it cannot hold (an emoji,
 * say) would fail the whole receipt on every retry, so typed text goes through this first.
 */
export function toLatin1(text: string): string {
  return text.replace(/[^\t\n\r -~\u00a0-\u00ff]/gu, '?')
}

/** The non-empty parts, one per line. */
export function joinNote(...parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join('\n')
}
