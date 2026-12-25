import type { LocalRepository } from '~/data/local-repo'
import type { LocalSession, LocalSessionItem } from '~/data/local-db'
import type { SyncTransport } from '~/features/sync/transport'
import { toTransferDocuments } from '~/features/sync/transfer-rows'
import { serverTransport } from '~/features/sync/transport'
import {
  DEFAULT_PULL_CHUNK_SIZE,
  MAX_PUSH_BYTES,
  MAX_PUSH_SESSIONS,
  PERMANENT_REJECT_CODES,
  TRANSFER_CHANGED_CODE,
  SESSION_STATUS,
} from '~/core/contracts/constants'
import {
  DIAG_EVENT,
  DIAG_LAST_PUSH_META_KEY,
  type DiagDetail,
  type DiagEntryInput,
} from '~/core/contracts/diag-events'
import { z } from 'zod'
import {
  itemRowSchema,
  locationRowSchema,
  purchaseItemRowSchema,
  purchaseRowSchema,
  transferItemRowSchema,
  transferRowSchema,
  type TransferSessionInput,
  unitRowSchema,
  vendorItemRowSchema,
  vendorRowSchema,
} from '~/core/contracts/schemas'
import type {
  CredentialFingerprint,
  PullKind,
  PullResult,
  PushResult,
  ReceiveSessionInput,
  SyncSessionResult,
} from '~/core/contracts/schemas'

/** Maximum timeout for a single sync request before considered failed. */
const SYNC_TIMEOUT_MS = 30_000

/** Maximum wait for the location access check that opens every sync (a small request). */
const ACCESS_REFRESH_TIMEOUT_MS = 10_000

/** Maximum wait for ONE pull chunk (a chunk holds at most `limit` rows, 500 by default). */
const PULL_TIMEOUT_MS = 60_000

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message = 'Sinkronisasi melebihi batas waktu (timeout).',
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** Logging is diagnostics only: a failing log write must never change the outcome of a session. */
async function safeLog(repo: LocalRepository, entry: DiagEntryInput): Promise<void> {
  try {
    await repo.logEvent(entry)
  } catch {
    // Ignore: see above.
  }
}

/**
 * `detail` plus the id of the server request that answered, when the server sent one. That id is on
 * every server log line of the push, so it is what lets IT match an entry of this trail (or a row
 * of its CSV export) to the server log. A server older than the field sends none, and the key is
 * then left out.
 */
function withRequestId(detail: DiagDetail, requestId: string | undefined): DiagDetail {
  return requestId ? { ...detail, requestId } : detail
}

/**
 * Total qty a session carried, as the SERVER counted it.
 *
 * Logged with a rejection or a temporary failure because it is the first thing asked after "which
 * document?" — and because it comes from the server's own answer, it also shows when the device
 * and the server disagree. Per-line figures stay out: `purchaseItemId` already identifies a line,
 * and nothing here carries a barcode, because a diagnostics file travels through chat apps.
 */
function sessionQtyTotal(result: SyncSessionResult): number {
  return result.lines.reduce((total, line) => total + line.sessionQty, 0)
}

export const PULL_KIND_ORDER: PullKind[] = [
  'locations',
  'units',
  'vendors',
  'items',
  'vendorItems',
  'purchases',
  'purchaseItems',
  'transfers',
  'transferItems',
]

export interface PullProgressEvent {
  kind: PullKind
  fetched: number
  total: number
}

export interface PullSummary {
  counts: Record<string, number>
  pulledAt: string
}

type PullRows = Array<Record<string, unknown>>

/**
 * The rows of one kind, checked against their schema. A mismatch fails the WHOLE download with a
 * message that names the kind and the first bad field; nothing has been swapped into Dexie yet, so
 * the data the operator had stays. The text suggests an update because the usual cause is a server
 * and a device of different versions.
 */
function parsePulled<T extends z.ZodType>(
  kind: PullKind,
  schema: T,
  rows: PullRows,
): Array<z.output<T>> {
  const parsed = z.array(schema).safeParse(rows)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue
      ? `${issue.path.join('.') || '(baris)'}: ${issue.message}`
      : 'bentuk tidak dikenal'
    throw new Error(
      `Data "${kind}" dari server tidak sesuai bentuk yang diharapkan (${where}). Perbarui aplikasi lalu coba lagi.`,
    )
  }
  return parsed.data
}

/**
 * Downloads every chunk of one kind into memory; nothing is written locally.
 *
 * The first chunk is asked for by `offset`, like an older server expects. When the answer carries
 * `nextAfter`, the server pages by key and the rest of the download follows that key: a chunk
 * then costs the same wherever it sits, and a row the ERP deactivates in the middle of the download
 * cannot make the next chunk skip one. An answer WITHOUT `nextAfter` is an older server, and the
 * download goes on by `offset` as it always did.
 */
async function fetchAllChunks(
  transport: SyncTransport,
  kind: PullKind,
  chunkSize: number,
  credentials: CredentialFingerprint[],
  timeoutMs: number,
  onProgress?: (event: PullProgressEvent) => void,
): Promise<{ rows: PullRows; total: number }> {
  const rows: PullRows = []
  let offset = 0
  let after: string | null = null
  let total = 0
  // Iteration limit as a safeguard against infinite loops.
  for (let guard = 0; guard < 100_000; guard += 1) {
    const result: PullResult = await withTimeout(
      transport.pull({
        kind,
        offset,
        limit: chunkSize,
        credentials,
        ...(after === null ? {} : { after }),
      }),
      timeoutMs,
      'Unduh data melebihi batas waktu (timeout). Periksa koneksi lalu coba lagi.',
    )
    // Only the first chunk counts the rows; a keyset chunk answers 0 and must not overwrite it.
    if (after === null) total = result.total
    for (const row of result.rows) rows.push(row)
    onProgress?.({ kind, fetched: rows.length, total })

    if (result.nextAfter !== undefined) {
      if (result.nextAfter === null) break
      if (result.nextAfter === after) {
        throw new Error('Server tidak maju saat mengunduh data. Coba lagi beberapa saat lagi.')
      }
      after = result.nextAfter
      offset = 0
      continue
    }
    // No `nextAfter`: an older server. But once the download follows a key, such an answer means the
    // server changed version halfway, and stopping here would swap an INCOMPLETE list into the device.
    if (after !== null) {
      throw new Error('Jawaban server tidak lengkap. Coba unduh data lagi.')
    }
    if (result.nextOffset === null) break
    offset = result.nextOffset
  }
  return { rows, total }
}

/**
 * FULL download of master data and receivable POs, chunk by chunk with progress.
 *
 * Full and not incremental, deliberately: there is no change-tracking column to drive a delta
 * sync against, so correctness comes from replacing everything.
 *
 * Everything is fetched first and only then swapped in, in one local transaction. A connection
 * dropping halfway therefore costs the operator a retry, not a device that can no longer
 * resolve a barcode. Receiving sessions are never part of the swap.
 */
export async function pullAllData(
  repo: LocalRepository,
  transport: SyncTransport = serverTransport,
  options: {
    chunkSize?: number
    timeoutMs?: number
    onProgress?: (event: PullProgressEvent) => void
  } = {},
): Promise<PullSummary> {
  const chunkSize = options.chunkSize ?? DEFAULT_PULL_CHUNK_SIZE
  const timeoutMs = options.timeoutMs ?? PULL_TIMEOUT_MS
  const credentials = await repo.listCredentialFingerprints()

  const collected = {} as Record<PullKind, PullRows>
  const counts: Record<string, number> = {}
  // Which half of the download is running. The two halves fail for entirely different reasons — a
  // weak warehouse connection versus a storage quota that cannot hold the swap, which is the
  // typical failure on a PDT — and this is what tells them apart in the exported CSV without
  // anyone having to read the message text. The swap MUST be inside the try: it is the one step
  // that writes ~50k rows, so it is the likeliest to fail, and it used to fail with no trace at all.
  let phase: 'fetch' | 'validate' | 'swap' = 'fetch'
  try {
    for (const kind of PULL_KIND_ORDER) {
      const { rows, total } = await fetchAllChunks(
        transport,
        kind,
        chunkSize,
        credentials,
        timeoutMs,
        options.onProgress,
      )
      collected[kind] = rows
      counts[kind] = rows.length || total
    }

    phase = 'validate'
    // Each kind's raw rows are released as soon as its checked copy exists: the 50k items would
    // otherwise sit in memory twice (raw and checked) next to everything else until the swap ends,
    // which is the number that matters on a PDT with little RAM.
    const validated = <T extends z.ZodType>(kind: PullKind, schema: T) => {
      const parsed = parsePulled(kind, schema, collected[kind])
      collected[kind] = []
      return parsed
    }
    const snapshot = {
      purchases: validated('purchases', purchaseRowSchema),
      purchaseItems: validated('purchaseItems', purchaseItemRowSchema),
      items: validated('items', itemRowSchema),
      units: validated('units', unitRowSchema),
      vendors: validated('vendors', vendorRowSchema),
      vendorItems: validated('vendorItems', vendorItemRowSchema),
    }
    const locations = validated('locations', locationRowSchema)
    const transfers = toTransferDocuments(
      validated('transfers', transferRowSchema),
      validated('transferItems', transferItemRowSchema),
    )

    phase = 'swap'
    await repo.replaceMasterData({
      ...snapshot,
      purchases: [...snapshot.purchases, ...transfers.purchases],
      purchaseItems: [...snapshot.purchaseItems, ...transfers.purchaseItems],
    })
    await repo.replaceLocations(locations)

    await repo.markPurchasesPulled()
    await repo.setMeta('lastPullAt', new Date().toISOString())
  } catch (error) {
    // Logged here and rethrown unchanged: the caller still decides what the operator is told, but
    // a download that died halfway now leaves a trace even when the operator simply taps again.
    await safeLog(repo, {
      level: 'error',
      category: 'pull',
      event: DIAG_EVENT.PULL_FAILED,
      message: `Unduh data gagal: ${error instanceof Error ? error.message : 'penyebab tidak diketahui'}`,
      detail: { phase, completedKinds: Object.keys(counts).length },
    })
    throw error
  }

  await safeLog(repo, {
    level: 'info',
    category: 'pull',
    event: DIAG_EVENT.PULL_RUN,
    message: `Unduh data selesai: ${counts.purchases ?? 0} PO, ${counts.transfers ?? 0} transfer, ${counts.items ?? 0} barang.`,
    detail: { ...counts },
  })
  return { counts, pulledAt: new Date().toISOString() }
}

/**
 * Refreshes the PO list and its progress figures, leaving the item master and every local
 * session alone. Download first, then swap, for the same reason as the full pull: a failed
 * refresh must leave the operator with the data they had.
 */
export async function refreshPurchases(
  repo: LocalRepository,
  transport: SyncTransport = serverTransport,
  options: {
    chunkSize?: number
    timeoutMs?: number
    onProgress?: (event: PullProgressEvent) => void
  } = {},
): Promise<{
  purchases: number
  purchaseItems: number
  transfers: number
  removedCount: number
  removedNumbers: string[]
}> {
  const chunkSize = options.chunkSize ?? DEFAULT_PULL_CHUNK_SIZE
  const timeoutMs = options.timeoutMs ?? PULL_TIMEOUT_MS
  const credentials = await repo.listCredentialFingerprints()
  const before = await repo.listPurchases()

  const purchases = await fetchAllChunks(
    transport,
    'purchases',
    chunkSize,
    credentials,
    timeoutMs,
    options.onProgress,
  )
  const purchaseItems = await fetchAllChunks(
    transport,
    'purchaseItems',
    chunkSize,
    credentials,
    timeoutMs,
    options.onProgress,
  )
  const transfers = await fetchAllChunks(
    transport,
    'transfers',
    chunkSize,
    credentials,
    timeoutMs,
    options.onProgress,
  )
  const transferItems = await fetchAllChunks(
    transport,
    'transferItems',
    chunkSize,
    credentials,
    timeoutMs,
    options.onProgress,
  )
  // Location names almost never change, so they are downloaded again only when the device has none
  // or when the users' locations differ from what the last download covered (a new location has
  // no name yet). Asked BEFORE the coverage is recorded below, which makes it current. A renamed
  // location reaches the device with the next full download.
  const needLocations =
    (await repo.db.locations.count()) === 0 || !(await repo.isPullCoverageCurrent())
  const locations = needLocations
    ? await fetchAllChunks(
        transport,
        'locations',
        chunkSize,
        credentials,
        timeoutMs,
        options.onProgress,
      )
    : null
  // Checked before anything is swapped, so a bad row leaves the PO list the operator had.
  const purchaseRows = parsePulled('purchases', purchaseRowSchema, purchases.rows)
  const purchaseItemRows = parsePulled('purchaseItems', purchaseItemRowSchema, purchaseItems.rows)
  const locationRows = locations
    ? parsePulled('locations', locationRowSchema, locations.rows)
    : null
  const transferRows = toTransferDocuments(
    parsePulled('transfers', transferRowSchema, transfers.rows),
    parsePulled('transferItems', transferItemRowSchema, transferItems.rows),
  )
  await repo.replacePurchases(
    [...purchaseRows, ...transferRows.purchases],
    [...purchaseItemRows, ...transferRows.purchaseItems],
  )
  if (locationRows) await repo.replaceLocations(locationRows)
  await repo.markPurchasesPulled()

  const after = await repo.listPurchases()
  const afterIds = new Set(after.map((purchase) => purchase.purchaseId))
  // Reported to the operator as "PO dihapus", so a received transfer leaving the list is not counted.
  const removed = before.filter(
    (purchase) => purchase.kind !== 'TRANSFER' && !afterIds.has(purchase.purchaseId),
  )
  await safeLog(repo, {
    level: 'info',
    category: 'pull',
    event: DIAG_EVENT.REFRESH_PO_RUN,
    message: `Daftar dokumen disegarkan: ${purchases.rows.length} PO aktif, ${transfers.rows.length} transfer masuk, ${removed.length} dihapus.`,
    detail: {
      purchases: purchases.rows.length,
      purchaseItems: purchaseItems.rows.length,
      transfers: transfers.rows.length,
      removed: removed.length,
    },
  })
  return {
    purchases: purchases.rows.length,
    purchaseItems: purchaseItems.rows.length,
    transfers: transfers.rows.length,
    removedCount: removed.length,
    removedNumbers: removed.map((purchase) => purchase.number ?? purchase.purchaseId),
  }
}

/**
 * Asks the server which locations each cached user may work in and stores the answer, then says
 * whether the PO list on the device still matches. `changed` is true when the locations of the
 * cached users differ from what the last PO download covered, which means the PO list must be
 * refreshed (new locations have no POs yet, and removed ones still show POs the user may no
 * longer see).
 *
 * A server that does not send `access` (older than this field) changes nothing: the device keeps
 * the lists it has. The caller must treat a throw as "could not refresh" and carry on with the
 * rest of the sync.
 *
 * Its wait is short on purpose (`ACCESS_REFRESH_TIMEOUT_MS`). It runs first in a sync, in the same
 * queue as the push and the PO download, so on a connection that looks online but carries
 * nothing every second it waits is a second the whole sync waits.
 */
export async function refreshAccess(
  repo: LocalRepository,
  transport: SyncTransport = serverTransport,
  options: { timeoutMs?: number } = {},
): Promise<{ changed: boolean }> {
  const credentials = await repo.listCredentialFingerprints()
  if (credentials.length === 0) return { changed: false }
  const result = await withTimeout(
    transport.checkCredentials({ credentials }),
    options.timeoutMs ?? ACCESS_REFRESH_TIMEOUT_MS,
    'Pemeriksaan akses lokasi melebihi batas waktu (timeout).',
  )
  if (!result.access) return { changed: false }
  for (const entry of result.access) {
    await repo.setUserLocations(entry.userId, entry.locationIds)
  }
  return { changed: !(await repo.isPullCoverageCurrent()) }
}

/**
 * Flattens a local session into the push payload.
 *
 * Fields are mapped one by one on purpose rather than spread: device-only state must not leak
 * to the server, and every id goes out as a string, since these values are too large for a
 * JSON number to carry intact. No document number is sent — the server assigns it.
 */
export function buildSessionPayload(
  session: LocalSession,
  items: readonly LocalSessionItem[],
  purchase: { vendorId: string; locationId: string; companyId: string },
): ReceiveSessionInput {
  return {
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    userId: session.userId,
    purchaseId: session.purchaseId,
    vendorId: purchase.vendorId,
    locationId: purchase.locationId,
    companyId: purchase.companyId,
    receiveDate: session.receiveDate,
    dueDate: null,
    invoiceNumber: session.invoiceNumber,
    doNumber: session.doNumber,
    finalizedAt: session.finalizedAt ?? new Date().toISOString(),
    items: items.map((line) => ({
      clientLineId: line.lineId,
      purchaseItemId: line.purchaseItemId,
      itemMasterId: line.itemMasterId,
      qty: line.qty,
      uomPurchaseId: line.uomPurchaseId,
      uomId: line.uomId,
      convQty: line.convQty,
      convFound: line.convFound,
      // Passed through as it is: `undefined` (omitted by JSON) and `null` mean different things
      // to the server, so never write `?? null` or `|| undefined` here.
      expiredDate: line.expiredDate,
    })),
  }
}

/** The transfer counterpart of `buildSessionPayload`. No unit and no document data: the server has both. */
export function buildTransferPayload(
  session: LocalSession,
  items: readonly LocalSessionItem[],
): TransferSessionInput {
  return {
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    userId: session.userId,
    transferId: session.purchaseId,
    receiveDate: session.receiveDate,
    finalizedAt: session.finalizedAt ?? new Date().toISOString(),
    note: session.transferNote ?? '',
    expected: session.expected ?? [],
    lines: items.map((line) => ({
      clientLineId: line.lineId,
      itemMasterId: line.itemMasterId,
      qty: line.qty,
    })),
    ...(session.nothingReceived && items.length === 0 ? { nothingReceived: true } : {}),
  }
}

export interface SyncOutcome {
  attempted: number
  synced: number
  failed: number
  revokedUserIds: string[]
  results: SyncSessionResult[]
  error?: string
}

function emptyOutcome(): SyncOutcome {
  return { attempted: 0, synced: 0, failed: 0, revokedUserIds: [], results: [] }
}

/** What applying the server's answers to the local sessions came to. */
interface AppliedAnswers {
  synced: number
  failed: number
  /** The answers that counted: the first answer for a session that was really sent. */
  handled: SyncSessionResult[]
}

type SendResult = { ok: true; response: PushResult } | { ok: false; outcome: SyncOutcome }

/**
 * The payloads of the sessions that can be sent. A session whose PO is gone from the device, or
 * that has no lines, cannot become a document: it is marked FAILED with the reason and left out.
 *
 * The batch stops growing once the next session would push the request past `maxBytes`
 * (MAX_PUSH_BYTES): that session and the ones behind it stay in the outbox, untouched, for the next
 * sync. The first payload is always taken, so a single large session can still go.
 */
export async function buildPayloads(
  repo: LocalRepository,
  pending: readonly LocalSession[],
  maxBytes: number = MAX_PUSH_BYTES,
): Promise<ReceiveSessionInput[]> {
  // One read for every PO of the batch and one for all their lines, instead of two per session.
  // shortcut: this reads the lines of every pending session, also of those that will not fit in
  // this request; read them in slices if an outbox ever grows too big for a PDT's memory.
  const purchases = await repo.getPurchasesById(pending.map((session) => session.purchaseId))
  const lines = await repo.sessionItemsBySession(pending.map((session) => session.sessionId))
  const payloads: ReceiveSessionInput[] = []
  let bytes = 0
  for (const session of pending) {
    const purchase = purchases.get(session.purchaseId)
    const items = lines.get(session.sessionId) ?? []
    if (!purchase || items.length === 0) {
      await repo.markFailed(
        session.sessionId,
        !purchase ? 'Data PO tidak tersedia di device.' : 'Sesi tidak memiliki item.',
      )
      continue
    }
    const payload = buildSessionPayload(session, items, {
      vendorId: purchase.vendorId,
      locationId: purchase.locationId,
      companyId: purchase.companyId,
    })
    const size = JSON.stringify(payload).length
    if (payloads.length > 0 && bytes + size > maxBytes) break
    bytes += size
    payloads.push(payload)
  }
  return payloads
}

/**
 * The payloads of the transfer sessions. They do not need the document to be on the device: the
 * session carries what was confirmed.
 * shortcut: no byte limit like `buildPayloads`; 200 transfer sessions stay far below it.
 */
export async function buildTransferPayloads(
  repo: LocalRepository,
  pending: readonly LocalSession[],
): Promise<TransferSessionInput[]> {
  const lines = await repo.sessionItemsBySession(pending.map((session) => session.sessionId))
  const payloads: TransferSessionInput[] = []
  for (const session of pending) {
    const items = lines.get(session.sessionId) ?? []
    if ((items.length === 0 && !session.nothingReceived) || !session.expected?.length) {
      await repo.markFailed(session.sessionId, 'Sesi tidak memiliki item.')
      continue
    }
    payloads.push(buildTransferPayload(session, items))
  }
  return payloads
}

/** What both push requests share: one per document kind. */
interface SentPayload {
  sessionId: string
  deviceId: string
}

type Send<P> = (body: {
  deviceId: string
  sessions: P[]
  credentials: CredentialFingerprint[]
}) => Promise<PushResult>

/**
 * The one push request. When it never lands nothing was stored, so every session goes back to the
 * queue as a retryable failure: the ordinary case in a warehouse, not an error.
 */
async function sendPayloads<P extends SentPayload>(
  repo: LocalRepository,
  send: Send<P>,
  payloads: readonly P[],
  credentials: CredentialFingerprint[],
  deviceId: string | undefined,
): Promise<SendResult> {
  try {
    const response = await withTimeout(
      send({
        deviceId: deviceId ?? payloads[0]!.deviceId,
        sessions: [...payloads],
        credentials,
      }),
      SYNC_TIMEOUT_MS,
    )
    return { ok: true, response }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Koneksi ke server gagal.'
    for (const payload of payloads) {
      await repo.markFailed(payload.sessionId, message)
    }
    await safeLog(repo, {
      level: 'error',
      category: 'sync',
      event: DIAG_EVENT.PUSH_TRANSPORT_FAILED,
      message: `Sinkronisasi gagal: ${message}`,
      detail: { sessions: payloads.length },
    })
    return {
      ok: false,
      outcome: {
        attempted: payloads.length,
        synced: 0,
        failed: payloads.length,
        revokedUserIds: [],
        results: [],
        error: message,
      },
    }
  }
}

/**
 * Writes ONE server answer onto its session and logs what is worth logging. Never throws: a local
 * write error (for example a storage error) must not undo a session the server already stored, so
 * it only turns the session back into a retryable failure.
 */
async function applyAnswer(
  repo: LocalRepository,
  result: SyncSessionResult,
  requestId: string | undefined,
): Promise<'synced' | 'failed'> {
  try {
    if (result.status === 'SYNCED') {
      await repo.markSynced(result.sessionId, {
        receiveId: result.receiveId ?? '',
        number: result.number ?? '',
        overReceive: result.overReceive,
        excessTotal: result.excessTotal,
        lines: result.lines,
        replay: result.code === 'IDEMPOTENT_REPLAY',
      })
      // Only the exception is logged, never every success. One push may carry 200 documents, so
      // an entry per accepted document would fill the whole ring buffer with rows nobody reads
      // and push out the failures the trail exists for; the per-run summary (finishRun) carries
      // the totals instead. A document accepted WITH an over-receive keeps its own entry,
      // because that is the one admin comes back about — as a warning, not an error, since
      // over-receive is flagged, not refused.
      if (result.overReceive) {
        await safeLog(repo, {
          level: 'warn',
          category: 'sync',
          event: DIAG_EVENT.PUSH_SESSION_OVER_RECEIVE,
          message: `Dokumen ${result.number ?? '-'} masuk dengan kelebihan terima.`,
          sessionId: result.sessionId,
          detail: withRequestId(
            {
              number: result.number ?? null,
              excessTotal: result.excessTotal,
              lines: result.lines.length,
              overLines: result.lines.filter((line) => line.overReceive).length,
            },
            requestId,
          ),
        })
      }
      return 'synced'
    }

    const code = result.code ?? ''
    const message = result.message ?? 'Gagal sinkronisasi.'
    if (code === TRANSFER_CHANGED_CODE) {
      await repo.reopenSession(result.sessionId, message, code)
      await safeLog(repo, {
        level: 'warn',
        category: 'sync',
        event: DIAG_EVENT.PUSH_SESSION_FAILED,
        message,
        sessionId: result.sessionId,
        detail: withRequestId({ code }, requestId),
      })
    } else if (PERMANENT_REJECT_CODES.includes(code)) {
      await repo.markRejected(result.sessionId, message, code)
      await safeLog(repo, {
        level: 'error',
        category: 'sync',
        event: DIAG_EVENT.PUSH_SESSION_REJECTED,
        message: `Sesi ditolak server (${code}): ${message}`,
        sessionId: result.sessionId,
        detail: withRequestId(
          { code, lines: result.lines.length, qty: sessionQtyTotal(result) },
          requestId,
        ),
      })
    } else {
      await repo.markFailed(result.sessionId, message, code)
      await safeLog(repo, {
        level: 'warn',
        category: 'sync',
        event: DIAG_EVENT.PUSH_SESSION_FAILED,
        message,
        sessionId: result.sessionId,
        detail: withRequestId(
          {
            code: code || null,
            lines: result.lines.length,
            qty: sessionQtyTotal(result),
          },
          requestId,
        ),
      })
    }
    return 'failed'
  } catch {
    // The local write failed. The session must not stay in SYNCING: it goes back to the queue
    // (markFailed never overrides a SYNCED session), and the next sync receives IDEMPOTENT_REPLAY
    // from the server.
    await repo
      .markFailed(
        result.sessionId,
        'Gagal menyimpan hasil sinkronisasi di perangkat. Akan dicoba lagi.',
      )
      .catch(() => undefined)
    return 'failed'
  }
}

/**
 * Applies every answer of the push, each on its own, and fails the sessions the server said nothing
 * about so none of them stays in SYNCING until the app restarts.
 */
async function applyAnswers(
  repo: LocalRepository,
  response: PushResult,
  payloads: readonly SentPayload[],
): Promise<AppliedAnswers> {
  let synced = 0
  let failed = 0
  const payloadIds = new Set(payloads.map((payload) => payload.sessionId))
  const answered = new Set<string>()
  const handled: SyncSessionResult[] = []
  for (const result of response.results) {
    // Only the first answer for a session that was really sent counts. An unknown id or a second
    // answer (a faulty server or an incompatible version) must not inflate synced/failed.
    if (!payloadIds.has(result.sessionId) || answered.has(result.sessionId)) {
      await safeLog(repo, {
        level: 'warn',
        category: 'sync',
        event: DIAG_EVENT.PUSH_RESULT_IGNORED,
        message: `Hasil sinkronisasi diabaikan (sesi tidak dikenal atau ganda): ${result.sessionId}`,
      })
      continue
    }
    answered.add(result.sessionId)
    handled.push(result)
    if ((await applyAnswer(repo, result, response.requestId)) === 'synced') synced += 1
    else failed += 1
  }

  // A session the server did not answer for must not stay in SYNCING until the app restarts.
  for (const payload of payloads) {
    if (answered.has(payload.sessionId)) continue
    failed += 1
    await repo
      .markFailed(
        payload.sessionId,
        'Server tidak mengembalikan hasil untuk sesi ini. Akan dicoba lagi.',
      )
      .catch(() => undefined)
  }
  return { synced, failed, handled }
}

/**
 * What follows a push that got an answer: the one summary entry, the "last push" stamp, the trim of
 * the trail and the removal of credentials the server revoked. None of it may fail a sync.
 */
async function finishRun(
  repo: LocalRepository,
  response: PushResult,
  sentCount: number,
  applied: AppliedAnswers,
): Promise<void> {
  // One summary per run. With the per-session entries covering everything that was NOT accepted,
  // this is what makes a 2000-entry ring buffer last: a quiet day costs one row.
  await safeLog(repo, {
    level: applied.failed > 0 ? 'warn' : 'info',
    category: 'sync',
    event: DIAG_EVENT.PUSH_RUN,
    message: `Kirim selesai: ${applied.synced} berhasil, ${applied.failed} gagal dari ${sentCount} dokumen.`,
    detail: withRequestId(
      { attempted: sentCount, synced: applied.synced, failed: applied.failed },
      response.requestId,
    ),
  })
  // Diagnostics only, shown on the screen as "Kirim terakhir". It records that a push RAN and got
  // an answer — not that every document in it succeeded.
  try {
    await repo.setMeta(DIAG_LAST_PUSH_META_KEY, new Date().toISOString())
  } catch {
    // Bookkeeping must never fail a sync.
  }
  // A trim on every push run that got an ANSWER from the server, so a device that writes few log
  // entries still gets trimmed without waiting for DIAG_PRUNE_EVERY. Deliberately not a guarantee
  // for every call: the two early returns in syncOutbox (nothing to send, and a transport failure)
  // skip it, so a device offline all day is still bounded by DIAG_PRUNE_EVERY alone.
  try {
    await repo.pruneSyncLog()
  } catch {
    // Same reason as above.
  }

  if (response.revoked.length > 0) {
    try {
      await repo.removeCredentialsForUsers(response.revoked.map((entry) => entry.userId))
    } catch {
      // The server reports the revocation again on the next sync.
    }
  }
}

/** Sends one kind of document and applies the answers. `pendingCount` includes unsendable ones. */
async function pushBatch<P extends SentPayload>(
  repo: LocalRepository,
  pendingCount: number,
  payloads: readonly P[],
  send: Send<P>,
  credentials: CredentialFingerprint[],
  deviceId: string | undefined,
): Promise<SyncOutcome> {
  if (pendingCount === 0) return emptyOutcome()
  if (payloads.length === 0) {
    await safeLog(repo, {
      level: 'warn',
      category: 'sync',
      event: DIAG_EVENT.PUSH_NO_PAYLOAD,
      message: `Tidak ada dokumen yang bisa dikirim; ${pendingCount} sesi di antrean ditandai gagal.`,
      detail: { pending: pendingCount },
    })
    return { ...emptyOutcome(), attempted: pendingCount, failed: pendingCount }
  }

  await repo.markSyncingMany(payloads.map((payload) => payload.sessionId))

  const sent = await sendPayloads(repo, send, payloads, credentials, deviceId)
  if (!sent.ok) return sent.outcome

  // The server's answer is in. From here on a local write error must never undo a session the
  // server already stored, so every result is handled on its own (see applyAnswer).
  const applied = await applyAnswers(repo, sent.response, payloads)
  await finishRun(repo, sent.response, payloads.length, applied)

  return {
    attempted: payloads.length,
    synced: applied.synced,
    failed: applied.failed,
    revokedUserIds: sent.response.revoked.map((entry) => entry.userId),
    results: applied.handled,
  }
}

/**
 * Sends the outbox oldest first and writes the server's answer onto each session.
 *
 * Nothing local is ever deleted before the server has confirmed it stored the document. The
 * answers are applied per session, so one rejected delivery does not disturb the others, and a
 * session the server said nothing about is marked failed rather than left in limbo.
 */
export async function syncOutbox(
  repo: LocalRepository,
  transport: SyncTransport = serverTransport,
  options: { deviceId?: string; respectAccessBackoff?: boolean } = {},
): Promise<SyncOutcome> {
  // A session left in SYNCING (e.g. the app died mid-push) is in neither the outbox nor the pending
  // count, so it would wait for the next app start. Sync runs never overlap (one queue per store),
  // hence anything still SYNCING at this point is stale: put it back in the queue first.
  try {
    await repo.resetStaleSyncingSessions()
  } catch {
    // Best effort: the sync itself goes on.
  }

  // FIFO batch within the server limit; the remaining sessions go with the next sync.
  const pending = (
    await repo.outboxSessions({ respectAccessBackoff: options.respectAccessBackoff })
  ).slice(0, MAX_PUSH_SESSIONS)
  if (pending.length === 0) return emptyOutcome()

  const credentials = await repo.listCredentialFingerprints()
  const orders = pending.filter((session) => session.kind !== 'TRANSFER')
  const transfers = pending.filter((session) => session.kind === 'TRANSFER')

  const first = await pushBatch(
    repo,
    orders.length,
    await buildPayloads(repo, orders),
    (body) => transport.push(body),
    credentials,
    options.deviceId,
  )
  // The request never landed: the second one would most likely fail the same way. The transfer
  // sessions stay in the queue untouched.
  if (first.error) return first

  const second = await pushBatch(
    repo,
    transfers.length,
    await buildTransferPayloads(repo, transfers),
    (body) => transport.pushTransfers(body),
    credentials,
    options.deviceId,
  )
  return {
    attempted: first.attempted + second.attempted,
    synced: first.synced + second.synced,
    failed: first.failed + second.failed,
    revokedUserIds: [...new Set([...first.revokedUserIds, ...second.revokedUserIds])],
    results: [...first.results, ...second.results],
    error: second.error,
  }
}

/**
 * How many sessions are still waiting to reach the server, for the queue badge in the app bar.
 * Counts PENDING and FAILED together: to the operator both mean "not in the system yet".
 */
export async function countPendingSessions(repo: LocalRepository): Promise<number> {
  const pending = await repo.db.sessions.where('status').equals(SESSION_STATUS.PENDING).count()
  const failed = await repo.db.sessions.where('status').equals(SESSION_STATUS.FAILED).count()
  return pending + failed
}
