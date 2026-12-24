import { and, eq, gte, inArray, like, lte, or, sql } from 'drizzle-orm'
import { getDb, withNamedLock, type Database } from '~/server/db/client'
import { invalidateCache } from '~/server/db/cache'
import { createLimiter } from '~/server/db/limiter'
import { hasPdtColumns } from '~/server/db/pdt-columns'
import { rowsOf } from '~/server/db/rows'
import {
  posItemMaster,
  posPurchase,
  posPurchaseItem,
  posReceive,
  posReceiveItem,
  posVendorItem,
  vendor,
} from '~/server/db/schema'
import { addDays, toMysqlDate, toMysqlDateTime } from '~/server/db/sql-utils'
import { serverEnv } from '~/server/env'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { getLocationIdsByUser } from '~/server/services/location-access'
import {
  authorizeDevice,
  failedResult,
  schemaRefusal,
  sumExcess,
  writeDocumentHistory,
} from '~/server/services/push-common'
import {
  DOCUMENT_DELETED_MESSAGE,
  documentCanceledMessage,
  findSessionRefs,
  sessionHistoryId,
} from '~/server/services/session-record'
import { buildNumber, buildPrefix } from '~/core/identity/doc-number'
import { composeId, IdGenerator, maxIdForApp, minIdForApp } from '~/core/identity/ids'
import {
  buildOverReceiveMemo,
  buildSessionNote,
  extractSessionId,
  isOverReceiveMemo,
  parseOverReceiveMemo,
  sessionNoteNeedles,
} from '~/core/receiving/memo'
import { resolveConvQty, type VendorItemRow } from '~/core/receiving/uom'
import { computeHeaderFinance, computeLineFinance } from '~/core/money/receive-finance'
import { dec2 } from '~/core/money/num'
import { evaluateSession, type LineEvaluation } from '~/core/receiving/over-receive'
import { resolveExpiredDateForWrite } from '~/core/receiving/expired-date'
import { sanitizeReceiveDate } from '~/core/receiving/receive-date'
import {
  LOCATION_FORBIDDEN_CODE,
  PULLABLE_PURCHASE_STATUS,
  RECEIVE_STATUS_CANCELED,
  RECEIVE_STATUS_DRAFT,
} from '~/core/contracts/constants'
import type {
  PushInput,
  PushResult,
  ReceiveSessionInput,
  SyncSessionResult,
} from '~/core/contracts/schemas'

const log = createLogger('sync')

/**
 * Database connections one running session holds at the same time: the session lock, the
 * document-number lock, and the transaction. Each named lock keeps its own connection, because
 * GET_LOCK belongs to the connection that took it.
 */
export const CONNECTIONS_PER_SESSION = 3

/**
 * Sessions processed at the same moment in this process, across ALL pushes. The pool has
 * DB_POOL_LIMIT connections (src/server/db/client.ts); with more sessions than it can serve, every
 * connection ends up held by a session that waits for one more, and nothing moves until a lock
 * times out (measured: 8 pushes at once took 20 seconds and half of them failed). Sessions beyond
 * the limit wait in line, which is slower for them but never makes them fail.
 */
export const SYNC_MAX_CONCURRENT_SESSIONS = 3

export const sessionLimiter = createLimiter(SYNC_MAX_CONCURRENT_SESSIONS)

/**
 * Lines of a receiving document written with one INSERT statement. A session may hold up to 5000
 * lines (MAX_SESSION_LINES), and one INSERT per line is one trip to the database per line while
 * the document-number lock is held. 500 rows per statement is far below the server's
 * max_allowed_packet (a row is a few hundred bytes) and still cuts the trips by a factor of 500.
 */
const RECEIVE_ITEM_INSERT_CHUNK = 500

/**
 * How far a device clock may run ahead before the lookup by note could miss a document. The
 * document of a session is written after the session was finalized, so the lookup only reads
 * documents from that moment on, minus this.
 */
const NOTE_LOOKUP_SLACK_MS = 45 * 24 * 60 * 60_000

type Row = Record<string, unknown>

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

/** `pos_receive.note` holds this session's marker, with or without the ";". */
function noteOfSession(sessionId: string) {
  return sessionNoteNeedles(sessionId).map((needle) =>
    like(posReceive.note, `%${escapeLike(needle)}%`),
  )
}

export interface SyncContext {
  db: Database
  now: () => Date
  prefix: string
  pdtAppIdx: number
  receiveIdGen: IdGenerator
  itemIdGen: IdGenerator
}

export interface SyncOptions {
  db?: Database
  now?: () => Date
  prefix?: string
  pdtAppIdx?: number
  receiveIdGen?: IdGenerator
  itemIdGen?: IdGenerator
}

// Per-process generator registry so IDs remain monotonic & unique across calls
// (two concurrent requests must not generate the same ID).
const generatorRegistry = new Map<number, { receive: IdGenerator; item: IdGenerator }>()

function generatorsFor(appIdx: number): { receive: IdGenerator; item: IdGenerator } {
  let entry = generatorRegistry.get(appIdx)
  if (!entry) {
    entry = { receive: new IdGenerator(appIdx), item: new IdGenerator(appIdx) }
    generatorRegistry.set(appIdx, entry)
  }
  return entry
}

function buildContext(options: SyncOptions): SyncContext {
  const pdtAppIdx = options.pdtAppIdx ?? serverEnv.pdtAppIdx
  const fallback = generatorsFor(pdtAppIdx)
  return {
    db: options.db ?? getDb(),
    now: options.now ?? (() => new Date()),
    prefix: options.prefix ?? serverEnv.receivePrefix,
    pdtAppIdx,
    receiveIdGen: options.receiveIdGen ?? fallback.receive,
    itemIdGen: options.itemIdGen ?? fallback.item,
  }
}

interface ExistingReceive {
  receiveId: bigint
  number: string | null
  note: string | null
  status: string | null
}

/** A session stored before: its document, or DELETED when only its history row is left. */
export type StoredSession = ExistingReceive | 'DELETED'

const EXISTING_COLUMNS = {
  receiveId: posReceive.receiveId,
  number: posReceive.number,
  note: posReceive.note,
  status: posReceive.status,
}

/**
 * Which of these sessions are already stored, found through the column and through the history row
 * (src/server/services/session-record.ts). Both are primary or unique keys, so this is cheap
 * enough to run again inside the transaction.
 */
export async function findStoredSessions(
  db: Database,
  sessionIds: string[],
): Promise<Map<string, StoredSession>> {
  const found = new Map<string, StoredSession>()
  if (sessionIds.length === 0) return found

  const byColumn = await db
    .select({ ...EXISTING_COLUMNS, sessionId: posReceive.pdtSessionId })
    .from(posReceive)
    .where(inArray(posReceive.pdtSessionId, sessionIds))
  for (const { sessionId, ...row } of byColumn) found.set(sessionId ?? '', row)

  const refs = await findSessionRefs(
    db,
    sessionIds.filter((id) => !found.has(id)),
  )
  if (refs.size === 0) return found
  const rows = await db
    .select(EXISTING_COLUMNS)
    .from(posReceive)
    .where(inArray(posReceive.receiveId, [...refs.values()]))
  const byId = new Map(rows.map((row) => [row.receiveId, row]))
  for (const [sessionId, refId] of refs) found.set(sessionId, byId.get(refId) ?? 'DELETED')
  return found
}

/**
 * Sessions stored before the column existed carry their id only in the note. Answered with ONE
 * scan instead of one per session: the note has no index, so the query reads every PDT document
 * from `sinceId` on (measured on 200 thousand documents: about 5 seconds to read all of them).
 *
 * A pattern ends with what follows the id in the note, so an id never matches a longer one, and
 * escapeLike keeps "%" and "_" literal. The exact match is made again in JS.
 */
export async function findExistingReceives(
  db: Database,
  sessionIds: string[],
  pdtAppIdx: number,
  // The ids hold the time, so a floor close to "now" turns a scan of every PDT document into a
  // scan of the newest ones.
  sinceId: bigint = minIdForApp(pdtAppIdx),
): Promise<Map<string, ExistingReceive>> {
  const wanted = new Set(sessionIds)
  const found = new Map<string, ExistingReceive>()
  if (wanted.size === 0) return found

  const patterns = [...wanted].flatMap(noteOfSession)
  const rows = await db
    .select(EXISTING_COLUMNS)
    .from(posReceive)
    .where(
      and(
        gte(posReceive.receiveId, sinceId),
        lte(posReceive.receiveId, maxIdForApp(pdtAppIdx)),
        or(...patterns),
      ),
    )
    .limit(Math.max(200, wanted.size * 5))

  for (const row of rows) {
    const id = extractSessionId(row.note)
    if (id !== null && wanted.has(id) && !found.has(id)) {
      found.set(id, row)
    }
  }
  return found
}

/** The oldest id a document of one of these sessions can have. */
function noteLookupFloor(
  sessions: readonly ReceiveSessionInput[],
  pdtAppIdx: number,
  now: Date,
): bigint {
  // Never later than now, for a device clock that is ahead; an unreadable time reads everything.
  const earliest = Math.min(
    now.getTime(),
    ...sessions.map((session) => Date.parse(session.finalizedAt) || 0),
  )
  return composeId(pdtAppIdx, Math.max(0, earliest - NOTE_LOOKUP_SLACK_MS), 0)
}

/** The column and history first, then the note for documents older than both. */
async function lookupSessions(
  ctx: SyncContext,
  sessions: readonly ReceiveSessionInput[],
): Promise<Map<string, StoredSession>> {
  const stored = await findStoredSessions(
    ctx.db,
    sessions.map((session) => session.sessionId),
  )
  const rest = sessions.filter((session) => !stored.has(session.sessionId))
  const found = await findExistingReceives(
    ctx.db,
    rest.map((session) => session.sessionId),
    ctx.pdtAppIdx,
    noteLookupFloor(rest, ctx.pdtAppIdx, ctx.now()),
  )
  for (const [id, row] of found) stored.set(id, row)
  return stored
}

async function readReceiveItems(db: Database, receiveId: bigint) {
  return db
    .select({
      receiveItemId: posReceiveItem.receiveItemId,
      purchaseItemId: posReceiveItem.purchaseItemId,
      itemMasterId: posReceiveItem.itemMasterId,
      qty: posReceiveItem.qty,
      memo: posReceiveItem.memo,
    })
    .from(posReceiveItem)
    .where(eq(posReceiveItem.receiveId, receiveId))
    .orderBy(posReceiveItem.receiveItemId)
}

function failed(
  session: ReceiveSessionInput,
  code: NonNullable<SyncSessionResult['code']>,
  message: string,
): SyncSessionResult {
  return failedResult(session.sessionId, code, message)
}

function lineResult(clientLineId: string, evaluation: LineEvaluation, memo: string | null) {
  return {
    clientLineId,
    purchaseItemId: evaluation.purchaseItemId,
    orderedQty: evaluation.orderedQty,
    previousQty: evaluation.previousQty,
    sessionQty: evaluation.sessionQty,
    newTotal: evaluation.newTotal,
    overReceive: evaluation.overReceive,
    excess: evaluation.excess,
    memo,
  }
}

function buildSuccessResult(
  session: ReceiveSessionInput,
  receiveId: bigint,
  number: string,
  lines: SyncSessionResult['lines'],
  code: NonNullable<SyncSessionResult['code']>,
  message: string,
): SyncSessionResult {
  return {
    sessionId: session.sessionId,
    status: 'SYNCED',
    receiveId: receiveId.toString(),
    number,
    overReceive: lines.some((line) => line.overReceive),
    excessTotal: sumExcess(lines),
    lines,
    code,
    message,
  }
}

async function buildReplayResult(
  db: Database,
  session: ReceiveSessionInput,
  existing: ExistingReceive,
): Promise<SyncSessionResult> {
  const items = await readReceiveItems(db, existing.receiveId)
  const lines = items.map((item, index) => {
    const memo = item.memo
    const parsedMemo = parseOverReceiveMemo(memo)
    const qty = Number(item.qty ?? 0)
    return {
      clientLineId: session.items[index]?.clientLineId ?? String(item.purchaseItemId),
      purchaseItemId: String(item.purchaseItemId),
      orderedQty: parsedMemo?.orderedQty ?? 0,
      // The memo stores newTotal = previousQty + qty, so previousQty is exactly the difference.
      previousQty: parsedMemo ? Math.max(0, dec2(parsedMemo.newTotal - qty)) : 0,
      sessionQty: qty,
      newTotal: parsedMemo?.newTotal ?? qty,
      overReceive: isOverReceiveMemo(memo),
      excess: parsedMemo?.excess ?? 0,
      memo,
    }
  })
  return buildSuccessResult(
    session,
    existing.receiveId,
    existing.number ?? '',
    lines,
    'IDEMPOTENT_REPLAY',
    'Sesi sudah pernah diproses; tidak ada dokumen ganda.',
  )
}

/** The answer for a session that was stored before: nothing is written again. */
async function answerStored(
  db: Database,
  session: ReceiveSessionInput,
  stored: StoredSession,
): Promise<SyncSessionResult> {
  if (stored === 'DELETED') {
    return failed(session, 'DOCUMENT_DELETED', DOCUMENT_DELETED_MESSAGE)
  }
  if (stored.status === RECEIVE_STATUS_CANCELED) {
    return failed(session, 'DOCUMENT_CANCELED', documentCanceledMessage(stored.number))
  }
  return buildReplayResult(db, session, stored)
}

async function resolveServerConv(
  db: Database,
  vendorId: bigint,
  itemIds: bigint[],
): Promise<VendorItemRow[]> {
  if (itemIds.length === 0) return []
  const rows = await db
    .select({
      vendorId: posVendorItem.vendorId,
      itemMasterId: posVendorItem.itemMasterId,
      uomPurchase: posVendorItem.uomPurchase,
      convQty: posVendorItem.convQty,
    })
    .from(posVendorItem)
    .where(and(eq(posVendorItem.vendorId, vendorId), inArray(posVendorItem.itemMasterId, itemIds)))

  return rows.map((row) => ({
    vendorId: String(row.vendorId),
    itemMasterId: String(row.itemMasterId),
    uomPurchase: String(row.uomPurchase),
    convQty: String(row.convQty ?? '0'),
  }))
}

/** The PO header of a session, read again from the database (never taken from the payload). */
async function readPurchaseHeader(db: Database, purchaseId: bigint) {
  const rows = await db
    .select({
      purchaseId: posPurchase.purchaseId,
      status: posPurchase.status,
      vendorId: posPurchase.vendorId,
      locationId: posPurchase.locationId,
      companyId: posPurchase.companyId,
      includeTax: posPurchase.includeTax,
      taxPercent: posPurchase.taxPercent,
      discountPercent: posPurchase.discountPercent,
      paymentType: posPurchase.paymentType,
      currencyId: posPurchase.currencyId,
      priceIncludeTax: posPurchase.priceIncludeTax,
    })
    .from(posPurchase)
    .where(eq(posPurchase.purchaseId, purchaseId))
    .limit(1)
  return rows[0]
}

type PurchaseHeader = NonNullable<Awaited<ReturnType<typeof readPurchaseHeader>>>

/** The PO lines a session refers to, restricted to lines that belong to THIS PO. */
async function readPurchaseLines(db: Database, purchaseId: bigint, purchaseItemIds: bigint[]) {
  return db
    .select({
      purchaseItemId: posPurchaseItem.purchaseItemId,
      purchaseId: posPurchaseItem.purchaseId,
      itemMasterId: posPurchaseItem.itemMasterId,
      qty: posPurchaseItem.qty,
      uomId: posPurchaseItem.uomId,
      amount: posPurchaseItem.amount,
      discountAmount: posPurchaseItem.discountAmount,
    })
    .from(posPurchaseItem)
    .where(
      and(
        inArray(posPurchaseItem.purchaseItemId, purchaseItemIds),
        eq(posPurchaseItem.purchaseId, purchaseId),
      ),
    )
}

type PurchaseLine = Awaited<ReturnType<typeof readPurchaseLines>>[number]

/**
 * Qty already received for these PO lines, summed over every document and device. Read from the
 * database and never trusted from the payload: several PDTs may be receiving one PO, so this is
 * the only place where the real total exists. It decides whether a session is an over-receive,
 * which is flagged, not refused.
 *
 * Call it only while the document lock is held (see writeReceiveDocument). Read any earlier, two
 * pushes for the same PO line at the same moment both get the total from before either of them,
 * and neither is flagged; tests/server/sync-concurrency.test.ts locks this.
 */
async function readAlreadyReceived(db: Database, purchaseItemIds: bigint[], itemIds: bigint[]) {
  // The item is filtered too, although the PO lines alone select the same rows: pos_receive_item
  // has an index on item_master_id and none on purchase_item_id, and with it the query reads a
  // few rows instead of the whole table (measured: 12 ms instead of 4 s on 600 thousand lines).
  // This assumes that a receipt line carries the item of its PO line. planSession guarantees it
  // for every document this app writes; for documents of the admin system the owner checks it once
  // on the real data (last query of scripts/sql/stockops-indexes-check.sql).
  return db
    .select({
      purchaseItemId: posReceiveItem.purchaseItemId,
      receivedQty: sql<string>`COALESCE(SUM(${posReceiveItem.qty}), 0)`,
    })
    .from(posReceiveItem)
    .where(
      and(
        inArray(posReceiveItem.purchaseItemId, purchaseItemIds),
        inArray(posReceiveItem.itemMasterId, itemIds),
        // A cancelled document did not bring the goods in, see RECEIVE_STATUS_CANCELED.
        sql`NOT EXISTS (
          SELECT 1 FROM ${posReceive}
          WHERE ${posReceive.receiveId} = ${posReceiveItem.receiveId}
            AND ${posReceive.status} = ${RECEIVE_STATUS_CANCELED}
        )`,
      ),
    )
    .groupBy(posReceiveItem.purchaseItemId)
}

/**
 * Everything a valid session needs before anything is written: the PO, its lines, the figures
 * the document will carry and the number prefix. What depends on OTHER documents (the counter and
 * the qty already received) is not in here: writeReceiveDocument reads that under its lock.
 */
interface SessionPlan {
  purchase: PurchaseHeader
  vendorId: bigint
  byPurchaseItem: Map<string, PurchaseLine>
  stockUomByItem: Map<string, bigint | null>
  purchaseItemIds: bigint[]
  itemIds: bigint[]
  lineFinancials: ReturnType<typeof computeLineFinance>[]
  headerFinance: ReturnType<typeof computeHeaderFinance>
  sanitized: ReturnType<typeof sanitizeReceiveDate>
  prefixNumber: string
  now: Date
}

type PlanOutcome = { ok: true; plan: SessionPlan } | { ok: false; result: SyncSessionResult }

/**
 * Reads what the session refers to and checks it, steps 2 to 6 of the story told in
 * processSession. Writes nothing. A session that must be refused comes back as `ok: false` with
 * the answer to send; the two refusals about the PO are PERMANENT (the device turns the session
 * into a rejection and drops it from the queue), while the location-access refusal is temporary so
 * the session waits as FAILED and goes through once access is granted again.
 */
async function planSession(
  ctx: SyncContext,
  session: ReceiveSessionInput,
  accessByUser: ReadonlyMap<string, readonly string[]>,
): Promise<PlanOutcome> {
  // 2) The PO must still exist and still be CHECKED. Admin can close or delete it while the
  //    device is offline with a session already open, so its status is re-read here and never
  //    taken from the payload.
  const purchase = await readPurchaseHeader(ctx.db, BigInt(session.purchaseId))
  if (!purchase) {
    return {
      ok: false,
      result: failed(session, 'PURCHASE_NOT_FOUND', 'PO tidak ditemukan di database pusat.'),
    }
  }
  if (purchase.status !== PULLABLE_PURCHASE_STATUS) {
    return {
      ok: false,
      result: failed(
        session,
        'PURCHASE_NOT_CHECKED',
        `PO sudah tidak berstatus ${PULLABLE_PURCHASE_STATUS} dan tidak boleh diterima.`,
      ),
    }
  }

  // 2b) The session's owner must be allowed to receive at the PO's location. Checked AFTER the
  //     PO's own status so a closed PO keeps its permanent answer, and never before the replay
  //     lookup in processSession: a document that is already stored answers as a replay even if
  //     the access was taken back since. A PO with no location (0/NULL) matches nobody's access.
  //     The answer is temporary on purpose (see LOCATION_FORBIDDEN_CODE): access can be granted
  //     again, and the session must wait with its lines intact.
  const purchaseLocation = String(purchase.locationId ?? 0n)
  if (!(accessByUser.get(session.userId) ?? []).includes(purchaseLocation)) {
    return {
      ok: false,
      result: failed(
        session,
        LOCATION_FORBIDDEN_CODE,
        'Kamu tidak punya akses ke lokasi PO ini. Hubungi admin; dokumen akan terkirim otomatis setelah akses diberikan.',
      ),
    }
  }

  const vendorId = purchase.vendorId ?? BigInt(0)

  // 3) Load the referenced PO lines and prove that each one belongs to THIS PO and to the
  //    item the device claims. The device checks this too, but it may have been working from
  //    a days-old pull; letting a mismatch through would book received goods against someone
  //    else's order.
  const purchaseItemIds = [...new Set(session.items.map((item) => BigInt(item.purchaseItemId)))]
  const purchaseItemRows = await readPurchaseLines(
    ctx.db,
    BigInt(session.purchaseId),
    purchaseItemIds,
  )

  const byPurchaseItem = new Map(purchaseItemRows.map((row) => [String(row.purchaseItemId), row]))
  for (const line of session.items) {
    const purchaseItem = byPurchaseItem.get(line.purchaseItemId)
    if (!purchaseItem) {
      return {
        ok: false,
        result: failed(
          session,
          'VALIDATION',
          `Barang (item PO ${line.purchaseItemId}) bukan bagian dari PO ini.`,
        ),
      }
    }
    if (String(purchaseItem.itemMasterId) !== line.itemMasterId) {
      return {
        ok: false,
        result: failed(
          session,
          'VALIDATION',
          `Barang (item PO ${line.purchaseItemId}) tidak cocok dengan master barang.`,
        ),
      }
    }
  }

  // 4) Smallest stock unit per item, which is what pos_receive_item.uom_id stores. The qty
  //    itself stays in the PO unit — src/core/receiving/uom.ts explains which column holds which.
  const itemIds = [...new Set(session.items.map((item) => BigInt(item.itemMasterId)))]
  const itemRows = await ctx.db
    .select({ itemMasterId: posItemMaster.itemMasterId, uomStockId: posItemMaster.uomStockId })
    .from(posItemMaster)
    .where(inArray(posItemMaster.itemMasterId, itemIds))
  const stockUomByItem = new Map(itemRows.map((row) => [String(row.itemMasterId), row.uomStockId]))

  // 5) Document finances: compute per-line & total (data sourced from PO).
  //     - item discount prorated against received qty
  //     - tax follows PO price_include_tax (0 = price excludes tax)
  //     - all figures rounded to 2 decimals (round half-up) via dec2()
  const lineFinancials: ReturnType<typeof computeLineFinance>[] = []
  let itemsTotalAmount = 0
  for (const line of session.items) {
    const purchaseItem = byPurchaseItem.get(line.purchaseItemId)!
    const finance = computeLineFinance({
      qtyReceived: dec2(line.qty),
      qtyOrdered: Number(purchaseItem.qty ?? 0),
      amount: Number(purchaseItem.amount ?? 0),
      discountAmountOrdered: Number(purchaseItem.discountAmount ?? 0),
    })
    lineFinancials.push(finance)
    itemsTotalAmount = dec2(itemsTotalAmount + finance.totalAmount)
  }
  const headerFinance = computeHeaderFinance({
    itemsTotalAmount,
    discountPercent: Number(purchase.discountPercent ?? 0),
    taxPercent: Number(purchase.taxPercent ?? 0),
    priceIncludeTax: Number(purchase.priceIncludeTax ?? 0),
  })

  // 6) Receive date & document number prefix.
  const now = ctx.now()
  const sanitized = sanitizeReceiveDate(session.receiveDate, now)
  const prefixNumber = buildPrefix(ctx.prefix, sanitized.parsed)

  return {
    ok: true,
    plan: {
      purchase,
      vendorId,
      byPurchaseItem,
      stockUomByItem,
      purchaseItemIds,
      itemIds,
      lineFinancials,
      headerFinance,
      sanitized,
      prefixNumber,
      now,
    },
  }
}

/**
 * Name of the lock every document is written under. ONE name for all months: the numbering only
 * needs one lock per month, but the qty already received is summed over all documents of a PO
 * line, so two documents dated in different months must not be written at the same time either.
 */
const DOCUMENT_LOCK = 'stockops:doc'

/**
 * Step 7: the document and all its lines in ONE transaction. A half-written receipt is wrong in
 * admin and invisible to the device, which would retry and duplicate it. The lock around the
 * transaction serializes what depends on the documents stored before this one: the counter (it is
 * MAX(counter) + 1 for the month, which two concurrent pushes would otherwise read as the same
 * value) and the qty already received (which decides over-receive).
 */
async function writeReceiveDocument(
  ctx: SyncContext,
  session: ReceiveSessionInput,
  plan: SessionPlan,
): Promise<SyncSessionResult> {
  const {
    purchase,
    vendorId,
    byPurchaseItem,
    stockUomByItem,
    purchaseItemIds,
    itemIds,
    lineFinancials,
    headerFinance,
    sanitized,
    prefixNumber,
    now,
  } = plan

  return withNamedLock(DOCUMENT_LOCK, async () =>
    ctx.db.transaction(async (tx) => {
      // Re-check inside the lock: another push may have stored this session meanwhile.
      const storedMeanwhile = (await findStoredSessions(tx, [session.sessionId])).get(
        session.sessionId,
      )
      if (storedMeanwhile) return answerStored(tx, session, storedMeanwhile)

      // Counted HERE, under the lock and inside the transaction, never earlier: every document
      // written before this one is committed by now, so it is part of the total.
      const alreadyRows = await readAlreadyReceived(tx, purchaseItemIds, itemIds)
      const evaluation = evaluateSession(
        session.items.map((item) => ({ purchaseItemId: item.purchaseItemId, qty: item.qty })),
        [...byPurchaseItem.values()].map((row) => ({
          purchaseItemId: String(row.purchaseItemId),
          orderedQty: Number(row.qty ?? 0),
        })),
        alreadyRows.map((row) => ({
          purchaseItemId: String(row.purchaseItemId),
          receivedQty: Number(row.receivedQty ?? 0),
        })),
      )

      const counterRows = rowsOf<Row>(
        await tx.execute(
          sql`SELECT COALESCE(MAX(counter), 0) AS max_counter FROM pos_receive WHERE prefix_number = ${prefixNumber}`,
        ),
      )
      const counter = Number(counterRows[0]?.max_counter ?? 0) + 1
      const number = buildNumber(prefixNumber, counter)
      const receiveId = ctx.receiveIdGen.next()

      // Due date follows vendor terms (vendor.due_date = number of days).
      const vendorRows = await tx
        .select({ dueDate: vendor.dueDate })
        .from(vendor)
        .where(eq(vendor.vendorId, vendorId))
        .limit(1)
      const dueDays = Number(vendorRows[0]?.dueDate ?? 0)
      const dueDate = toMysqlDate(
        dueDays > 0 ? addDays(sanitized.parsed, dueDays) : sanitized.parsed,
      )

      await tx.insert(posReceive).values({
        receiveId,
        status: RECEIVE_STATUS_DRAFT,
        note: buildSessionNote({
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          userId: session.userId,
        }),
        approval1: BigInt(0),
        approval2: BigInt(0),
        approval3: BigInt(0),
        includeTax: purchase.includeTax ?? 0,
        totalTax: String(headerFinance.totalTax),
        totalAmount: String(headerFinance.totalAmount),
        taxPercent: purchase.taxPercent ?? '0',
        discountPercent: purchase.discountPercent ?? '0',
        discountTotal: String(headerFinance.discountTotal),
        paymentType: purchase.paymentType ?? null,
        locationId: purchase.locationId ?? BigInt(0),
        userId: BigInt(session.userId),
        number,
        counter,
        vendorId,
        date: sanitized.value,
        currencyId: purchase.currencyId ?? null,
        prefixNumber,
        purchaseId: BigInt(session.purchaseId),
        dueDate,
        invoiceNumber: session.invoiceNumber,
        doNumber: session.doNumber,
        type: 1,
        priceIncludeTax: purchase.priceIncludeTax ?? 0,
        createdAt: sanitized.value,
        pdtSessionId: session.sessionId,
      })

      // Document history for admin system: new incoming receipt created from PDT.
      await writeDocumentHistory(
        tx,
        ctx.pdtAppIdx,
        {
          type: 2,
          userId: BigInt(session.userId),
          description: `New incoming document ${number} created from PDT device ${session.deviceId}.`,
          refId: receiveId,
          date: toMysqlDateTime(now),
        },
        sessionHistoryId(session.sessionId),
      )

      const vendorItemRows = await resolveServerConv(tx, vendorId, itemIds)

      const resultLines: SyncSessionResult['lines'] = []
      const itemRows: Array<typeof posReceiveItem.$inferInsert> = []
      // The day an older device (one that sends no expiry date at all) still gets, as before.
      const receiveDay = toMysqlDate(sanitized.parsed)
      let invalidExpiredCount = 0
      for (let index = 0; index < evaluation.lines.length; index += 1) {
        const line = evaluation.lines[index]!
        const input = session.items[index]!
        const purchaseItem = byPurchaseItem.get(line.purchaseItemId)!
        const finance = lineFinancials[index]!
        const uomPurchaseId = String(purchaseItem.uomId ?? 0)
        const conv = resolveConvQty(vendorItemRows, {
          vendorId: String(purchase.vendorId ?? 0),
          itemMasterId: input.itemMasterId,
          uomPurchaseId,
        })
        const memo = line.overReceive
          ? buildOverReceiveMemo({
              orderedQty: line.orderedQty,
              newTotal: line.newTotal,
              excess: line.excess,
            })
          : null

        const expired = resolveExpiredDateForWrite(input.expiredDate, receiveDay)
        if (expired.invalid) invalidExpiredCount += 1

        itemRows.push({
          receiveItemId: ctx.itemIdGen.next(),
          itemMasterId: BigInt(input.itemMasterId),
          qty: String(line.sessionQty),
          totalAmount: String(finance.totalAmount),
          amount: String(finance.amount),
          discountAmount: String(finance.discountAmount),
          deliveryDate: sanitized.value,
          uomId: stockUomByItem.get(input.itemMasterId) ?? BigInt(0),
          receiveId,
          purchaseItemId: BigInt(line.purchaseItemId),
          expiredDate: expired.value,
          apCoaId: BigInt(0),
          type: 0,
          companyId: purchase.companyId ?? BigInt(0),
          isBonus: 0,
          memo,
          status: null,
          priceImport: '0.00',
          transport: '0.00',
          bea: '0.00',
          komisi: '0.00',
          lainLain: '0.00',
          segment1Id: BigInt(0),
          convUnit: '1',
          dis1Percent: '0.00',
          dis1Val: '0.00',
          dis2Percent: '0.00',
          dis2Val: '0.00',
          dis3Percent: '0.00',
          dis3Val: '0.00',
          dis4Percent: '0.00',
          dis4Val: '0.00',
          uomPurchaseId: BigInt(uomPurchaseId),
          qtyPurchase: String(conv.convQty),
          expiredCheckStatus: 0,
          expiredCheckId: BigInt(0),
        })

        resultLines.push(lineResult(input.clientLineId, line, memo))
      }

      if (invalidExpiredCount > 0) {
        log.warn(
          { sessionId: session.sessionId, lines: invalidExpiredCount },
          'expired_date tidak valid, ditulis NULL',
        )
      }

      // The ids were handed out in the order of the lines, and a replay pairs stored rows with the
      // lines of the payload by that order, so the chunks must keep it.
      for (let from = 0; from < itemRows.length; from += RECEIVE_ITEM_INSERT_CHUNK) {
        await tx
          .insert(posReceiveItem)
          .values(itemRows.slice(from, from + RECEIVE_ITEM_INSERT_CHUNK))
      }

      const overCount = resultLines.filter((line) => line.overReceive).length
      const message =
        overCount > 0
          ? `${overCount} item melebihi pesanan dan menunggu persetujuan admin.`
          : 'Dokumen penerimaan berhasil dikirim.'

      return buildSuccessResult(session, receiveId, number, resultLines, 'OK', message)
    }),
  )
}

/**
 * One session, start to finish. In order: replay (the session was stored already), plan (read and
 * check what it refers to, including location access), write (the document and its lines).
 *
 * The lock on the session id serializes two pushes of the SAME session, so it is never stored
 * twice. Every refusal below is an answer, not an exception: one bad session never sinks the
 * rest of the push.
 */
async function processSession(
  ctx: SyncContext,
  session: ReceiveSessionInput,
  alreadyStored: StoredSession | null,
  accessByUser: ReadonlyMap<string, readonly string[]>,
): Promise<SyncSessionResult> {
  const sessionLockName = `stockops:sess:${session.sessionId}`

  return withNamedLock(sessionLockName, async () => {
    // 1) Has this session already been stored? A device whose answer never arrived retries the
    //    same session, so it is looked up first and the existing document replayed (or refused,
    //    when the admin has cancelled or deleted it since). `alreadyStored` is the answer of the
    //    one lookup that syncPush made for the whole push. A session stored by another push after
    //    that lookup is found by the check inside the transaction in writeReceiveDocument.
    if (alreadyStored) return answerStored(ctx.db, session, alreadyStored)

    const planned = await planSession(ctx, session, accessByUser)
    if (!planned.ok) return planned.result

    return writeReceiveDocument(ctx, session, planned.plan)
  })
}

/**
 * Turns a device's finalized sessions into receiving documents, one session at a time and in
 * the order the device sent them (oldest first).
 *
 * Each session is answered individually: one bad session does not sink the rest of the push,
 * and the answer tells the device whether to retry (temporary) or give up (permanent). A
 * session that throws unexpectedly is reported as a temporary failure, because the operator's
 * work must never be dropped on the strength of a server bug.
 */
export async function syncPush(input: PushInput, options: SyncOptions = {}): Promise<PushResult> {
  const startedAt = Date.now()
  const ctx = buildContext(options)

  const { revoked, refusal } = await authorizeDevice(input, ctx.db)
  if (refusal) return refusal
  if (!(await hasPdtColumns(ctx.db))) return schemaRefusal(input.sessions, revoked)

  // One lookup for every session of the push. A failure here fails the whole push, on purpose:
  // carrying on without it would store a session twice. It stands in the same line as the
  // sessions: the note part can be a scan of seconds (a session finalized long ago), and a dozen
  // pushes at the same moment would otherwise run a dozen scans at once and hold most of the pool.
  const lookup = await sessionLimiter.run(() => lookupSessions(ctx, input.sessions))
  const alreadyStored = lookup.value

  // One lookup for the owners of every session that is not stored yet. Sessions already stored
  // never reach the access check (they answer as replays), so their owners are not even looked up.
  const ownersToCheck = [
    ...new Set(
      input.sessions
        .filter((session) => !alreadyStored.has(session.sessionId))
        .map((session) => session.userId),
    ),
  ]
  const accessByUser = await getLocationIdsByUser(ownersToCheck, ctx.db)

  const results: SyncSessionResult[] = []
  let waitedMs = lookup.waitedMs
  for (const session of input.sessions) {
    try {
      const ran = await sessionLimiter.run(() =>
        processSession(ctx, session, alreadyStored.get(session.sessionId) ?? null, accessByUser),
      )
      const result = ran.value
      waitedMs += ran.waitedMs
      results.push(result)
      if (result.status === 'FAILED') {
        log.warn({ sessionId: session.sessionId, code: result.code }, 'sesi tidak diterima')
      }
    } catch (error) {
      // Internal details (SQL, lock names) stay in the server log only.
      log.error({ err: error, sessionId: session.sessionId }, 'sesi gagal diproses')
      results.push(
        failed(
          session,
          'SERVER_ERROR',
          withReference('Kesalahan server saat menyimpan dokumen. Coba kirim ulang.', error),
        ),
      )
    }
  }

  // "Already received" aggregate changed => bust cache so subsequent pulls are accurate.
  invalidateCache('receivedAggregate')

  const notAccepted = results.filter((result) => result.status === 'FAILED').length
  log.info(
    {
      deviceId: input.deviceId,
      sessions: results.length,
      synced: results.length - notAccepted,
      failed: notAccepted,
      durationMs: Date.now() - startedAt,
      waitedMs,
    },
    'push selesai',
  )

  return { results, revoked, serverTime: new Date().toISOString() }
}
