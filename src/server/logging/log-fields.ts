/**
 * The fields a log call may carry next to its message. The list is closed on purpose: a typo such
 * as "session_id" fails the type check instead of creating a second spelling that nobody greps
 * for. Add a field here before using it. The request id (`reqId`), the scope and the environment
 * are added by the logger itself and are not listed.
 */
export type LogFields = {
  /** The thrown value; written as an object (type, message, code, sql, stack, cause) */
  err?: unknown
  /** Free text that is not an error object */
  reason?: string
  /** Name of the server function */
  fn?: string
  /** What a download was fetching: a pull kind such as "purchases" */
  kind?: string
  sessionId?: string
  deviceId?: string
  /** The login ID in normalized form (lower case, no accents), never the password */
  loginId?: string
  /** Failed login attempts counted so far for one login ID */
  attempts?: number
  /** Number of sessions in a push */
  sessions?: number
  /** Number of lines of one session that a log line is about */
  lines?: number
  /** How long a push took from start to answer, in milliseconds */
  durationMs?: number
  /** How long the sessions of a push stood in the queue before they could start, in milliseconds */
  waitedMs?: number
  synced?: number
  failed?: number
  /** The result code of one session, for example "PURCHASE_NOT_FOUND" */
  code?: string
  /** A report from the browser: where it came from and which page */
  origin?: string
  route?: string
  userAgent?: string
  clientError?: { name: string; message: string; stack?: string }
}
