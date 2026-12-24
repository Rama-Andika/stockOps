/** Shared domain constants (used by server & client). */

export const PURCHASE_STATUS = {
  DRAFT: 'DRAFT',
  CHECKED: 'CHECKED',
  APPROVED: 'APPROVED',
  CLOSED: 'CLOSED',
} as const

/**
 * A PO may only be received while it is CHECKED: approved for the warehouse, not yet closed.
 * This is the single gate used in three places — the pull query, the local PO list, and the
 * server's re-check at sync time. The last one is not redundant: admin can move a PO out of
 * CHECKED while a device is offline with a session already open for it.
 */
export const PULLABLE_PURCHASE_STATUS = PURCHASE_STATUS.CHECKED

/**
 * Receiving documents created here are always DRAFT. Moving one on to CHECKED or APPROVED is
 * the admin website's job, so this app never writes any other status — a document that
 * arrived as DRAFT is what tells the admin team it still needs a human.
 */
export const RECEIVE_STATUS_DRAFT = 'DRAFT'

/**
 * A receipt the admin cancelled. Its lines stay in `pos_receive_item`, so every sum of "already
 * received" must leave them out, or the delivery that replaces it is flagged as over-receive. The
 * ERP's own sum does count them; leaving them out was the owner's decision.
 */
export const RECEIVE_STATUS_CANCELED = 'CANCELED'

/**
 * Lifecycle of a receiving session on the device:
 *
 *   RUNNING  -> being filled in; the only state in which lines can be added or edited
 *   PENDING  -> finalized and waiting in the outbox
 *   SYNCING  -> currently being pushed; never persists across runs (see
 *               resetStaleSyncingSessions, which returns leftovers to PENDING)
 *   SYNCED   -> accepted, has an official document number, read-only from here on
 *   FAILED   -> temporary problem (offline, server error); stays in the queue and is retried
 *   REJECTED -> refused permanently (PO closed, deleted or invalid); leaves the queue
 *
 * The split between FAILED and REJECTED is the whole point of this enum: a FAILED session
 * still holds the operator's work and must never be dropped, while retrying a REJECTED one
 * can only fail again. Never test these values by hand to decide whether a session may be
 * edited — ask canEditSession(), which also checks who owns it.
 */
export const SESSION_STATUS = {
  RUNNING: 'RUNNING',
  PENDING: 'PENDING',
  SYNCING: 'SYNCING',
  SYNCED: 'SYNCED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
} as const

export type SessionStatus = (typeof SESSION_STATUS)[keyof typeof SESSION_STATUS]

export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  RUNNING: 'Berjalan',
  PENDING: 'Belum terkirim',
  SYNCING: 'Mengirim…',
  SYNCED: 'Tersinkron',
  FAILED: 'Gagal kirim',
  REJECTED: 'Ditolak',
}

/**
 * Transfer documents (`pos_transfer`). The ERP writes the status WITH a space. Stock rows of a
 * transfer use type 2 for goods leaving a location and type 3 for goods arriving; between send and
 * receive they sit in the one `pos_location` whose type is 'In Transit'.
 */
export const TRANSFER_STATUS_IN_TRANSIT = 'IN TRANSIT'
export const TRANSFER_STATUS_APPROVED = 'APPROVED'
export const TRANSFER_STATUS_CANCELED = 'CANCELED'
export const TRANSIT_LOCATION_TYPE = 'In Transit'
export const STOCK_TYPE_TRANSFER_OUT = 2
export const STOCK_TYPE_TRANSFER_IN = 3
/** `document_history.type` under which the ERP keeps the history of a transfer document. */
export const HISTORY_TYPE_TRANSFER = 0
/** Longest note an operator may add to the documents created for a difference. */
export const TRANSFER_NOTE_MAX_LENGTH = 200
/**
 * The admin edited the document after the operator counted it. Nothing was written; the session goes
 * back to RUNNING with its scans so the operator can check them against the new document.
 */
export const TRANSFER_CHANGED_CODE = 'TRANSFER_CHANGED'
/**
 * The ERP data of the document is not complete enough to receive it (no matching transit stock).
 * Temporary: the admin fixes it in the ERP and the next sync goes through.
 */
export const TRANSFER_BLOCKED_CODE = 'TRANSFER_BLOCKED'

/**
 * Server failure codes that are PERMANENT: the session is rejected & cannot
 * be retried (e.g., PO closed/deleted, or invalid items).
 */
export const PERMANENT_REJECT_CODES: readonly string[] = [
  'PURCHASE_NOT_FOUND',
  'PURCHASE_NOT_CHECKED',
  'VALIDATION',
  'TRANSFER_NOT_FOUND',
  'TRANSFER_CLOSED',
  'DOCUMENT_DELETED',
  'DOCUMENT_CANCELED',
]

/**
 * How far a PO has been received, derived from ordered total vs received total across every
 * document and device — not from the sessions on this device alone. OVER is a state the
 * operator is allowed to reach: receiving more than ordered is flagged for admin, never
 * blocked at the scanner.
 */
export const PROGRESS_STATUS = {
  NONE: 'NONE',
  PARTIAL: 'PARTIAL',
  FULL: 'FULL',
  OVER: 'OVER',
} as const

export type ProgressStatus = (typeof PROGRESS_STATUS)[keyof typeof PROGRESS_STATUS]

export const PROGRESS_LABEL: Record<ProgressStatus, string> = {
  NONE: 'Belum',
  PARTIAL: 'Sebagian',
  FULL: 'Lengkap',
  OVER: 'Lebih',
}

/**
 * Rows per request while pulling master data. The first download on a device covers roughly
 * 50k items, which a PDT cannot hold in one response: chunking keeps each request small
 * enough to survive a weak warehouse connection and lets the UI show real progress.
 */
export const DEFAULT_PULL_CHUNK_SIZE = 500

/**
 * Local `meta` key: '1' when the PO list could not be refreshed after a sync (e.g. an
 * IDEMPOTENT_REPLAY) and must be retried; '0' once a refresh/download succeeded.
 */
export const PURCHASES_STALE_META_KEY = 'purchasesStale'

/** Local `meta` key: ISO time of the last PO list swap (full download or PO refresh). */
export const PURCHASES_PULLED_AT_META_KEY = 'purchasesPulledAt'

/**
 * How recent a PO list swap must be for a login not to download the list again. A login and the
 * automatic sync it triggers both want a current list; whichever runs second finds it fresh.
 */
export const PURCHASES_FRESH_MS = 60_000

/**
 * Prefix of the local `meta` keys that record "this device has learned the locations of this
 * user" (`<prefix><userId>`). A user with no location rows is ambiguous without it: it can mean
 * the server gave them none, or that the device has not asked yet (an app update, a first run).
 */
export const USER_LOCATIONS_KNOWN_META_PREFIX = 'userLocationsKnown:'

/** Max sessions per push request (validated by the server, enforced by the client outbox). */
export const MAX_PUSH_SESSIONS = 200

/** Max lines per receiving session in a push request. */
export const MAX_SESSION_LINES = 5000

/**
 * Soft cap on the size of ONE push request, in characters of its JSON (about bytes: the payload is
 * ids, digits and barcodes). Half of the server's default body limit (`MAX_BODY_BYTES` in
 * scripts/serve.mjs, 64 MiB): 200 sessions of 5000 lines would be far above that limit, and the
 * outbox always starts with the same oldest sessions, so a refused batch would be refused forever.
 * The sessions that do not fit simply go with the next sync. One session always goes, however large.
 */
export const MAX_PUSH_BYTES = 32 * 1024 * 1024

/**
 * Sanity bound for a single scan's qty, in PO units. Not a business rule — a guard rail: without
 * it a stuck scanner or a barcode typed into the qty field writes an absurd qty into the session,
 * which is then pushed and prorated into the document's financial fields. Raise it if a real
 * receipt ever legitimately needs more in ONE line.
 */
export const MAX_SCAN_QTY = 100_000

/**
 * How old local master data may be before an online login re-downloads it in full. There is
 * no incremental sync: a shift that starts with stale items and prices would scan against
 * yesterday's catalogue, so the trade is a slower login once a day against wrong data.
 */
export const MASTER_DATA_STALE_HOURS = 12

/** Column length limit for memo (pos_receive_item.memo = varchar(120)). */
export const MEMO_MAX_LENGTH = 120

/**
 * Prefixes of the two markers this app hides inside existing admin text columns, because it
 * may not add columns of its own. `note` carries the session id and is what makes a re-sent
 * push idempotent; `memo` carries the over-receive flag the admin worklist searches for.
 * Both are parsed again on the way back, here and by the admin team — see src/core/receiving/memo.ts
 * before changing either string.
 */
export const NOTE_SESSION_PREFIX = 'PDT|SESS='
export const MEMO_OVER_PREFIX = 'PDT|OVER'

/**
 * The server's answer for a session whose owner may not receive at the PO's location.
 *
 * Deliberately NOT in PERMANENT_REJECT_CODES: access is granted and taken back in the ERP, so the
 * session must keep its scanned lines, stay in the queue as FAILED and go through by itself once
 * the access is back. Adding it to that list would make it rejected for good.
 */
export const LOCATION_FORBIDDEN_CODE = 'LOCATION_FORBIDDEN'

/**
 * The server's answer when the columns StockOps needs are not in the database yet. Temporary: the
 * session stays in the queue and goes through once they are there.
 */
export const SCHEMA_NOT_READY_CODE = 'SCHEMA_NOT_READY'

/**
 * Local `meta` key: the locations the last successful PO download covered, as a JSON array. A sync
 * compares it with the locations of the users cached now; any difference means the PO list on the
 * device no longer matches and must be refreshed.
 */
export const PURCHASE_COVERAGE_META_KEY = 'pullCoverage'

/**
 * How long an automatic sync leaves a session alone after the server refused it for location
 * access. A manual send ignores the pause. Without it, a queue full of refused sessions would be
 * retried on every automatic sync.
 */
export const ACCESS_RETRY_BACKOFF_MS = 15 * 60_000
/** Refusals that only an admin can clear: automatic syncs wait out the pause above. */
export const BACKOFF_CODES: readonly string[] = [
  'LOCATION_FORBIDDEN',
  'TRANSFER_BLOCKED',
  'SCHEMA_NOT_READY',
]
