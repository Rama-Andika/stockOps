import { and, eq, gte, inArray, like, lte, or, sql } from 'drizzle-orm'
import { getDb, withNamedLock, type Database } from '~/server/db/client'
import { invalidateCache } from '~/server/db/cache'
import { createLimiter } from '~/server/db/limiter'
import { rowsOf, str } from '~/server/db/rows'
import {
  documentHistory,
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
import { checkCredentialRevocations, UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { getLocationIdsByUser } from '~/server/services/location-access'
import { buildNumber, buildPrefix } from '~/core/identity/doc-number'
import { composeId, IdGenerator, maxIdForApp, minIdForApp } from '~/core/identity/ids'
import {
  buildOverReceiveMemo,
  buildSessionNote,
  extractSessionId,
  isOverReceiveMemo,
  parseOverReceiveMemo,
} from '~/core/receiving/memo'
import { resolveConvQty, type VendorItemRow } from '~/core/receiving/uom'
import { computeHeaderFinance, computeLineFinance } from '~/core/money/receive-finance'
import { dec2 } from '~/core/money/num'
import { evaluateSession, type LineEvaluation } from '~/core/receiving/over-receive'
import { sanitizeReceiveDate } from '~/core/receiving/receive-date'
import {
  LOCATION_FORBIDDEN_CODE,
  PULLABLE_PURCHASE_STATUS,
  RECEIVE_STATUS_DRAFT,
  NOTE_SESSION_PREFIX,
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

const sessionLimiter = createLimiter(SYNC_MAX_CONCURRENT_SESSIONS)

/**
 * Lines of a receiving document written with one INSERT statement. A session may hold up to 5000
 * lines (MAX_SESSION_LINES), and one INSERT per line is one trip to the database per line while
 * the document-number lock is held. 500 rows per statement is far below the server's
 * max_allowed_packet (a row is a few hundred bytes) and still cuts the trips by a factor of 500.
 */
const RECEIVE_ITEM_INSERT_CHUNK = 500

/**
 * How far before the start of a push the check inside the transaction still looks for a document
 * of the same session. Every session that was already stored when the push began is found by the
 * one lookup at the start of the push (findExistingReceives); what the check inside the
 * transaction must find is a document stored by ANOTHER push while this one runs. Such a document
 * has an id minted after this push began. The margin covers clocks of several processes that
 * differ by a little.
 */
const IDEMPOTENCY_WINDOW_MS = 5 * 60_000

type Row = Record<string, unknown>

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

export interface SyncContext {
  db: Database
  now: () => Date
  prefix: string
  pdtAppIdx: number
  receiveIdGen: IdGenerator
  itemIdGen: IdGenerator
  docHistoryIdGen: IdGenerator
}

export interface SyncOptions {
  db?: Database
  now?: () => Date
  prefix?: string
  pdtAppIdx?: number
  receiveIdGen?: IdGenerator
  itemIdGen?: IdGenerator
  docHistoryIdGen?: IdGenerator
}

// Per-process generator registry so IDs remain monotonic & unique across calls
// (two concurrent requests must not generate the same ID).
const generatorRegistry = new Map<
  number,
  { receive: IdGenerator; item: IdGenerator; docHistory: IdGenerator }
>()

function generatorsFor(appIdx: number): {
  receive: IdGenerator
  item: IdGenerator
  docHistory: IdGenerator
} {
  let entry = generatorRegistry.get(appIdx)
  if (!entry) {
    entry = {
      receive: new IdGenerator(appIdx),
      item: new IdGenerator(appIdx),
      docHistory: new IdGenerator(appIdx),
    }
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
    docHistoryIdGen: options.docHistoryIdGen ?? fallback.docHistory,
  }
}

interface ExistingReceive {
  receiveId: bigint
  number: string | null
  note: string | null
}

export async function findExistingReceive(
  db: Database,
  sessionId: string,
  pdtAppIdx: number,
  // Only documents with an id from here on are looked at. The ids hold the time, so a floor close
  // to "now" turns a scan of every PDT document into a scan of the newest few.
  sinceId: bigint = minIdForApp(pdtAppIdx),
): Promise<ExistingReceive | null> {
  // Constrain lookup to PDT ID namespace (using PK index) for efficiency,
  // then match sessionId EXACTLY in JS (avoids LIKE wildcard issues).
  const pattern = `%${NOTE_SESSION_PREFIX}${escapeLike(sessionId)};%`
  const rows = await db
    .select({
      receiveId: posReceive.receiveId,
      number: posReceive.number,
      note: posReceive.note,
    })
    .from(posReceive)
    .where(
      and(
        gte(posReceive.receiveId, sinceId),
        lte(posReceive.receiveId, maxIdForApp(pdtAppIdx)),
        like(posReceive.note, pattern),
      ),
    )
    .limit(200)

  for (const row of rows) {
    if (extractSessionId(row.note) === sessionId) {
      return { receiveId: row.receiveId, number: row.number, note: row.note }
    }
  }
  return null
}

/**
 * Which of these sessions are already stored, answered with ONE scan instead of one per session.
 * The note of a document has no index, so every lookup reads all PDT documents; a push of 200
 * sessions used to mean 400 of those scans (measured on 200 thousand documents: about 5 seconds
 * for each scan, and about 5 seconds for this one query with all 200 patterns).
 *
 * A pattern ends with ";" so an id never matches a longer one, and escapeLike keeps "%" and "_"
 * literal. The exact match is made again in JS, as in findExistingReceive.
 */
export async function findExistingReceives(
  db: Database,
  sessionIds: string[],
  pdtAppIdx: number,
): Promise<Map<string, ExistingReceive>> {
  const wanted = new Set(sessionIds)
  const found = new Map<string, ExistingReceive>()
  if (wanted.size === 0) return found

  const patterns = [...wanted].map((id) =>
    like(posReceive.note, `%${NOTE_SESSION_PREFIX}${escapeLike(id)};%`),
  )
  const rows = await db
    .select({
      receiveId: posReceive.receiveId,
      number: posReceive.number,
      note: posReceive.note,
    })
    .from(posReceive)
    .where(
      and(
        gte(posReceive.receiveId, minIdForApp(pdtAppIdx)),
        lte(posReceive.receiveId, maxIdForApp(pdtAppIdx)),
        or(...patterns),
      ),
    )
    .limit(Math.max(200, wanted.size * 5))

  for (const row of rows) {
    const id = extractSessionId(row.note)
    if (id !== null && wanted.has(id) && !found.has(id)) {
      found.set(id, { receiveId: row.receiveId, number: row.number, note: row.note })
    }
  }
  return found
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
  return {
    sessionId: session.sessionId,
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
    excessTotal: lines.reduce((acc, line) => acc + line.excess, 0),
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
 * Everything a valid session needs before anything is written: the PO, its lines, the figures
 * the document will carry and the number prefix. Nothing in it touches the database again,
 * except the lookups inside writeReceiveDocument that need the lock (the document counter).
 */
interface SessionPlan {
  purchase: PurchaseHeader
  vendorId: bigint
  byPurchaseItem: Map<string, PurchaseLine>
  stockUomByItem: Map<string, bigint | null>
  itemIds: bigint[]
  evaluation: ReturnType<typeof evaluateSession>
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

  // 5) Qty already received for these PO lines, summed over every document and device. Read
  //    here rather than trusted from the payload: several PDTs may be receiving one PO at the
  //    same time, so this is the only point where the real total exists. It decides whether
  //    the session is an over-receive — which is flagged, not refused.
  const alreadyRows = await ctx.db
    .select({
      purchaseItemId: posReceiveItem.purchaseItemId,
      receivedQty: sql<string>`COALESCE(SUM(${posReceiveItem.qty}), 0)`,
    })
    .from(posReceiveItem)
    // The item is filtered too, although the PO lines alone select the same rows: pos_receive_item
    // has an index on item_master_id and none on purchase_item_id, and with it the query reads a
    // few rows instead of the whole table (measured: 12 ms instead of 4 s on 600 thousand lines).
    // This assumes that a receipt line carries the item of its PO line. Step 3 guarantees it for
    // every document this app writes; for documents of the admin system the owner checks it once
    // on the real data (see docs/invariants/sync-concurrency.md).
    .where(
      and(
        inArray(posReceiveItem.purchaseItemId, purchaseItemIds),
        inArray(posReceiveItem.itemMasterId, itemIds),
      ),
    )
    .groupBy(posReceiveItem.purchaseItemId)

  const evaluation = evaluateSession(
    session.items.map((item) => ({ purchaseItemId: item.purchaseItemId, qty: item.qty })),
    purchaseItemRows.map((row) => ({
      purchaseItemId: String(row.purchaseItemId),
      orderedQty: Number(row.qty ?? 0),
    })),
    alreadyRows.map((row) => ({
      purchaseItemId: String(row.purchaseItemId),
      receivedQty: Number(row.receivedQty ?? 0),
    })),
  )

  // 5b) Document finances: compute per-line & total (data sourced from PO).
  //     - item discount prorated against received qty
  //     - tax follows PO price_include_tax (0 = price excludes tax)
  //     - all figures rounded to 2 decimals (round half-up) via dec2()
  const lineFinancials: ReturnType<typeof computeLineFinance>[] = []
  let itemsTotalAmount = 0
  for (let index = 0; index < evaluation.lines.length; index += 1) {
    const line = evaluation.lines[index]!
    const purchaseItem = byPurchaseItem.get(line.purchaseItemId)!
    const finance = computeLineFinance({
      qtyReceived: line.sessionQty,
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
      itemIds,
      evaluation,
      lineFinancials,
      headerFinance,
      sanitized,
      prefixNumber,
      now,
    },
  }
}

/**
 * Step 7: the document and all its lines in ONE transaction. A half-written receipt is wrong in
 * admin and invisible to the device, which would retry and duplicate it. The lock around the
 * transaction serializes the numbering — the counter is MAX(counter) + 1 for the month, which
 * two concurrent pushes would otherwise read as the same value.
 */
async function writeReceiveDocument(
  ctx: SyncContext,
  session: ReceiveSessionInput,
  plan: SessionPlan,
  idempotencyFloorId: bigint,
): Promise<SyncSessionResult> {
  const {
    purchase,
    vendorId,
    byPurchaseItem,
    stockUomByItem,
    itemIds,
    evaluation,
    lineFinancials,
    headerFinance,
    sanitized,
    prefixNumber,
    now,
  } = plan

  return withNamedLock(`stockops:doc:${prefixNumber}`, async () =>
    ctx.db.transaction(async (tx) => {
      // Re-check idempotency inside the lock.
      const existingInTx = await findExistingReceive(
        tx,
        session.sessionId,
        ctx.pdtAppIdx,
        idempotencyFloorId,
      )
      if (existingInTx) return buildReplayResult(tx, session, existingInTx)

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
      })

      // Document history for admin system: new incoming receipt created from PDT.
      await tx.insert(documentHistory).values({
        documentHistoryId: ctx.docHistoryIdGen.next(),
        type: 2,
        userId: BigInt(session.userId),
        employeeId: BigInt(0),
        description: `New incoming document ${number} created from PDT device ${session.deviceId}.`,
        refId: receiveId,
        date: toMysqlDateTime(now),
      })

      const vendorItemRows = await resolveServerConv(tx, vendorId, itemIds)

      const resultLines: SyncSessionResult['lines'] = []
      const itemRows: Array<typeof posReceiveItem.$inferInsert> = []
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
          expiredDate: toMysqlDate(sanitized.parsed),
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
  alreadyStored: ExistingReceive | null,
  idempotencyFloorId: bigint,
  accessByUser: ReadonlyMap<string, readonly string[]>,
): Promise<SyncSessionResult> {
  const sessionLockName = `stockops:sess:${session.sessionId}`

  return withNamedLock(sessionLockName, async () => {
    // 1) Has this session already been stored? A device whose answer never arrived retries the
    //    same session, so the session marker in pos_receive.note is looked up first and the
    //    existing document replayed. `alreadyStored` is the answer of the one lookup that
    //    syncPush made for the whole push. A session stored by another push after that lookup is
    //    found by the check inside the transaction in writeReceiveDocument.
    if (alreadyStored) return buildReplayResult(ctx.db, session, alreadyStored)

    const planned = await planSession(ctx, session, accessByUser)
    if (!planned.ok) return planned.result

    return writeReceiveDocument(ctx, session, planned.plan, idempotencyFloorId)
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

  // Revocation check first, for every credential cached on the device — not just the sender.
  const revoked = await checkCredentialRevocations(input.credentials, ctx.db)

  // Device authentication: at least one cached credential must still be valid.
  // Sessions of a user whose own credential was revoked are still accepted (the goods
  // were physically received), as long as the device itself is trusted.
  const revokedIds = new Set(revoked.map((entry) => entry.userId))
  const deviceAuthorized = input.credentials.some(
    (credential) => !revokedIds.has(credential.userId),
  )
  if (!deviceAuthorized) {
    log.warn(
      { deviceId: input.deviceId, sessions: input.sessions.length },
      'perangkat tidak berwenang',
    )
    return {
      results: input.sessions.map((session) =>
        failed(session, 'UNAUTHORIZED', UNAUTHORIZED_MESSAGE),
      ),
      revoked,
      serverTime: new Date().toISOString(),
    }
  }

  // One lookup for every session of the push. A failure here fails the whole push, on purpose:
  // carrying on without it would store a session twice. It stands in the same line as the
  // sessions: it is a scan of seconds on a big history, and a dozen pushes at the same moment
  // would otherwise run a dozen scans at once and hold most of the pool.
  const lookup = await sessionLimiter.run(() =>
    findExistingReceives(
      ctx.db,
      input.sessions.map((session) => session.sessionId),
      ctx.pdtAppIdx,
    ),
  )
  const alreadyStored = lookup.value
  const idempotencyFloorId = composeId(
    ctx.pdtAppIdx,
    Math.max(0, startedAt - IDEMPOTENCY_WINDOW_MS),
    0,
  )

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
        processSession(
          ctx,
          session,
          alreadyStored.get(session.sessionId) ?? null,
          idempotencyFloorId,
          accessByUser,
        ),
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

/**
 * The over-receive lines admin has to decide on, read back out of the memo markers. Used here
 * for verification and demos.
 */
export async function overReceiveWorklist(db: Database = getDb(), limit = 50) {
  const rows = await db
    .select({
      receiveId: posReceive.receiveId,
      number: posReceive.number,
      receiveItemId: posReceiveItem.receiveItemId,
      purchaseId: posReceive.purchaseId,
      purchaseNumber: posPurchase.number,
      vendorName: vendor.name,
      itemMasterId: posReceiveItem.itemMasterId,
      itemName: posItemMaster.name,
      memo: posReceiveItem.memo,
    })
    .from(posReceiveItem)
    .innerJoin(posReceive, eq(posReceive.receiveId, posReceiveItem.receiveId))
    .leftJoin(posPurchase, eq(posPurchase.purchaseId, posReceive.purchaseId))
    .leftJoin(vendor, eq(vendor.vendorId, posReceive.vendorId))
    .leftJoin(posItemMaster, eq(posItemMaster.itemMasterId, posReceiveItem.itemMasterId))
    .where(like(posReceiveItem.memo, 'PDT|OVER%'))
    .limit(limit)

  return rows.map((row) => {
    const parsed = parseOverReceiveMemo(row.memo)
    return {
      receiveId: str(row.receiveId),
      number: row.number ?? null,
      receiveItemId: str(row.receiveItemId),
      purchaseId: str(row.purchaseId),
      purchaseNumber: row.purchaseNumber ?? null,
      vendorName: row.vendorName ?? '',
      itemMasterId: str(row.itemMasterId),
      itemName: row.itemName ?? '',
      orderedQty: parsed?.orderedQty ?? 0,
      newTotal: parsed?.newTotal ?? 0,
      excess: parsed?.excess ?? 0,
      memo: row.memo ?? '',
    }
  })
}
