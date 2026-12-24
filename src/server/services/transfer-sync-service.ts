/**
 * Receiving a transfer document. Unlike a PO receipt, which only creates a DRAFT for the admin,
 * this FINISHES the ERP's own document: it approves it and moves the stock out of the transit
 * location, so every write happens in one transaction or not at all.
 */

import { sql } from 'drizzle-orm'
import { getDb, withNamedLock, type Database } from '~/server/db/client'
import { hasPdtColumns } from '~/server/db/pdt-columns'
import { rowsOf, str } from '~/server/db/rows'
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
import { sessionLimiter } from '~/server/services/sync-service'
import { toMysqlDateTime } from '~/server/db/sql-utils'
import { buildNumber, buildPrefix } from '~/core/identity/doc-number'
import {
  isStockComplete,
  readTransferItems,
  readTransitRows,
  type TransferItemRecord,
  type TransitStockRecord,
} from '~/server/services/transfer-stock'
import { IdGenerator } from '~/core/identity/ids'
import { dec2 } from '~/core/money/num'
import { sanitizeReceiveDate } from '~/core/receiving/receive-date'
import {
  allocate,
  diffQuantities,
  sameQuantities,
  sumByItem,
  transferLineKey,
  type ItemDiff,
  notOnDocument,
} from '~/core/transfer/quantities'
import {
  buildTransferMarker,
  hasReceiveMarker,
  isReturnNote,
  joinNote,
  toLatin1,
} from '~/core/transfer/note'
import {
  HISTORY_TYPE_TRANSFER,
  LOCATION_FORBIDDEN_CODE,
  STOCK_TYPE_TRANSFER_IN,
  STOCK_TYPE_TRANSFER_OUT,
  TRANSFER_BLOCKED_CODE,
  TRANSFER_CHANGED_CODE,
  TRANSFER_STATUS_APPROVED,
  TRANSFER_STATUS_CANCELED,
  TRANSFER_STATUS_IN_TRANSIT,
} from '~/core/contracts/constants'
import type {
  PushResult,
  SyncSessionResult,
  TransferPushInput,
  TransferSessionInput,
} from '~/core/contracts/schemas'

const log = createLogger('sync')

type Row = Record<string, unknown>
type FailureCode = NonNullable<SyncSessionResult['code']>

/**
 * Held while a document number is picked and written: the counter is MAX + 1 per prefix, which two
 * writers would read as the same value.
 */
const NUMBERING_LOCK = 'stockops:trfdoc'

/**
 * How often a transaction is run in total. The ERP numbers its own documents without that lock, so
 * a number can be taken; two receipts writing stock at once can also deadlock.
 */
const TRANSACTION_ATTEMPTS = 3

interface Generators {
  stock: IdGenerator
  transfer: IdGenerator
  item: IdGenerator
}

export interface TransferSyncOptions {
  db?: Database
  now?: () => Date
  pdtAppIdx?: number
}

interface Context {
  db: Database
  now: () => Date
  appIdx: number
  ids: Generators
}

// One set of generators per process, so two concurrent requests never mint the same id.
const generators = new Map<number, Generators>()

function generatorsFor(appIdx: number): Generators {
  let entry = generators.get(appIdx)
  if (!entry) {
    entry = {
      stock: new IdGenerator(appIdx),
      transfer: new IdGenerator(appIdx),
      item: new IdGenerator(appIdx),
    }
    generators.set(appIdx, entry)
  }
  return entry
}

function refused(
  session: TransferSessionInput,
  code: FailureCode,
  message: string,
): SyncSessionResult {
  return failedResult(session.sessionId, code, message)
}

function accepted(
  session: TransferSessionInput,
  number: string,
  sent: ReadonlyMap<string, number>,
  code: 'OK' | 'IDEMPOTENT_REPLAY',
  message: string,
): SyncSessionResult {
  const lines = session.lines.map((line) => {
    const sentQty = sent.get(line.itemMasterId) ?? 0
    const excess = Math.max(0, dec2(line.qty - sentQty))
    return {
      clientLineId: line.clientLineId,
      purchaseItemId: transferLineKey(session.transferId, line.itemMasterId),
      orderedQty: sentQty,
      previousQty: 0,
      sessionQty: line.qty,
      newTotal: line.qty,
      overReceive: excess > 0,
      excess,
      memo: null,
    }
  })
  const excessTotal = sumExcess(lines)
  return {
    sessionId: session.sessionId,
    status: 'SYNCED',
    receiveId: session.transferId,
    number,
    overReceive: excessTotal > 0,
    excessTotal,
    lines,
    code,
    message,
  }
}

/**
 * Rows written by one statement. A transfer may hold 5000 lines, and one statement per line kept a
 * receipt of that size far beyond the 30 seconds a device waits for its answer.
 */
const WRITE_CHUNK = 500

function chunked<T>(rows: readonly T[]): T[][] {
  const chunks: T[][] = []
  for (let from = 0; from < rows.length; from += WRITE_CHUNK) {
    chunks.push(rows.slice(from, from + WRITE_CHUNK))
  }
  return chunks
}

/** What a new stock row changes compared to the row it is made from. */
interface StockMovement {
  sourceStockId: string
  stockId: bigint
  locationId: string
  type: number
  inOut: 1 | -1
  qty: number
  transferItemId: string
}

/** What all rows of one document share. */
interface MovementDocument {
  date: string
  userId: bigint
  number: string
  transferId: string
}

/**
 * New stock rows made from existing ones: the item, unit and price stay, only the movement changes.
 * Done in SQL so decimals and dates never pass through JavaScript. The movements travel as a
 * derived table; STRAIGHT_JOIN makes the database walk it first and look each source row up by
 * its primary key, never scan `pos_stock`. The CASTs fix the column types of that table.
 */
async function copyStockRows(
  db: Database,
  movements: readonly StockMovement[],
  document: MovementDocument,
): Promise<void> {
  for (const chunk of chunked(movements)) {
    const rows = sql.join(
      chunk.map(
        (row) => sql`SELECT
          CAST(${BigInt(row.sourceStockId)} AS UNSIGNED) AS source_id,
          CAST(${row.stockId} AS UNSIGNED) AS new_id,
          CAST(${BigInt(row.locationId)} AS UNSIGNED) AS new_location_id,
          CAST(${row.type} AS UNSIGNED) AS new_type,
          CAST(${row.inOut} AS SIGNED) AS new_in_out,
          CAST(${row.qty} AS DECIMAL(22,3)) AS new_qty,
          CAST(${BigInt(row.transferItemId)} AS SIGNED) AS new_item_id`,
      ),
      sql` UNION ALL `,
    )
    await db.execute(sql`
      INSERT INTO pos_stock
        (stock_id, location_id, type, qty, price, total, item_master_id, item_code, item_barcode,
         item_name, unit_id, unit, in_out, date, user_id, no_faktur, incoming_id, retur_id,
         transfer_id, transfer_in_id, adjustment_id, opname_id, sales_detail_id, type_item,
         receive_item_id, retur_item_id, transfer_item_id, adjustment_item_id, company_id,
         costing_id, costing_item_id, repack_id, repack_item_id, lot_number, expired_date, status,
         owner_id, owner_detail_id)
      SELECT
        m.new_id, m.new_location_id, m.new_type, m.new_qty, s.price,
        ROUND(s.price * m.new_qty, 2), s.item_master_id, s.item_code, s.item_barcode, s.item_name,
        s.unit_id, s.unit, m.new_in_out, ${document.date}, ${document.userId}, ${document.number},
        s.incoming_id, s.retur_id, ${BigInt(document.transferId)}, s.transfer_in_id,
        s.adjustment_id, s.opname_id, s.sales_detail_id, s.type_item, s.receive_item_id,
        s.retur_item_id, m.new_item_id, s.adjustment_item_id, s.company_id, s.costing_id,
        s.costing_item_id, s.repack_id, s.repack_item_id, s.lot_number, s.expired_date, s.status,
        s.owner_id, s.owner_detail_id
      FROM (${rows}) m
      STRAIGHT_JOIN pos_stock s ON s.stock_id = m.source_id
    `)
  }
}

/** First row per item, so that looking one up is not a walk through all lines every time. */
function firstByItem<T extends { itemMasterId: string }>(rows: readonly T[]): Map<string, T> {
  const byItem = new Map<string, T>()
  for (const row of rows) if (!byItem.has(row.itemMasterId)) byItem.set(row.itemMasterId, row)
  return byItem
}

/** One line in the ERP's history of a transfer, so an admin sees that a device touched it. */
async function writeHistory(
  ctx: Context,
  tx: Database,
  session: TransferSessionInput,
  transferId: bigint,
  description: string,
  id?: bigint,
): Promise<void> {
  await writeDocumentHistory(
    tx,
    ctx.appIdx,
    {
      type: HISTORY_TYPE_TRANSFER,
      userId: BigInt(session.userId),
      description,
      refId: transferId,
      date: toMysqlDateTime(ctx.now()),
    },
    id,
  )
}

interface Receipt {
  header: Row
  items: TransferItemRecord[]
  transit: TransitStockRecord[]
  diffs: ItemDiff[]
  date: string
}

/**
 * Approves the original document: status, approver, date, the accepted qty per line, and the two
 * stock movements per line (out of transit, into the destination). The accepted qty never exceeds
 * what was sent, and the sent qty itself is not touched.
 */
async function approveOriginal(
  ctx: Context,
  tx: Database,
  session: TransferSessionInput,
  receipt: Receipt,
): Promise<void> {
  const { header, items, transit, diffs, date } = receipt
  const transferId = BigInt(session.transferId)
  const userId = BigInt(session.userId)
  const note = joinNote(str(header.note ?? ''), buildTransferMarker('RCV', session))

  await tx.execute(sql`
    UPDATE pos_transfer
    SET status = ${TRANSFER_STATUS_APPROVED}, approval_1 = ${userId}, approval_1_date = ${date},
        date = ${date}, note = ${note}, pdt_session_id = ${session.sessionId}, pdt_doc_type = 'RCV'
    WHERE transfer_id = ${transferId}
  `)
  await writeHistory(
    ctx,
    tx,
    session,
    transferId,
    `Transfer document ${str(header.number)} received from PDT device ${session.deviceId}.`,
    sessionHistoryId(session.sessionId),
  )

  const rowsByItem = new Map<string, TransferItemRecord[]>()
  for (const item of items) {
    const rows = rowsByItem.get(item.itemMasterId)
    if (rows) rows.push(item)
    else rowsByItem.set(item.itemMasterId, [item])
  }
  const approvals: { transferItemId: string; qty: number }[] = []
  for (const diff of diffs) {
    const rows = rowsByItem.get(diff.itemMasterId) ?? []
    const approved = allocate(
      rows.map((row) => Number(row.qty)),
      diff.received,
    )
    for (const [index, row] of rows.entries()) {
      approvals.push({ transferItemId: row.transferItemId, qty: approved[index] ?? 0 })
    }
  }
  for (const chunk of chunked(approvals)) {
    const cases = sql.join(
      chunk.map((row) => sql`WHEN ${BigInt(row.transferItemId)} THEN ${row.qty}`),
      sql` `,
    )
    const ids = sql.join(
      chunk.map((row) => sql`${BigInt(row.transferItemId)}`),
      sql`, `,
    )
    await tx.execute(sql`
      UPDATE pos_transfer_item SET qty_approve = CASE transfer_item_id ${cases} END
      WHERE transfer_item_id IN (${ids})
    `)
  }

  const destination = str(header.to_location_id)
  const movements: StockMovement[] = []
  for (const source of transit) {
    const movement = {
      sourceStockId: source.stockId,
      qty: Number(source.qty),
      transferItemId: source.transferItemId,
    }
    movements.push({
      ...movement,
      stockId: ctx.ids.stock.next(),
      locationId: source.locationId,
      type: STOCK_TYPE_TRANSFER_OUT,
      inOut: -1,
    })
    movements.push({
      ...movement,
      stockId: ctx.ids.stock.next(),
      locationId: destination,
      type: STOCK_TYPE_TRANSFER_IN,
      inOut: 1,
    })
  }
  await copyStockRows(tx, movements, {
    date,
    userId,
    number: str(header.number),
    transferId: session.transferId,
  })
}

interface DocumentNumber {
  prefix: string
  counter: number
  number: string
}

/** `<location code><MMYY><NNNN>`, or null when the ERP gave the location no code. */
async function nextTransferNumber(
  tx: Database,
  locationId: string,
  date: Date,
): Promise<DocumentNumber | null> {
  const location = rowsOf<Row>(
    await tx.execute(sql`SELECT code FROM pos_location WHERE location_id = ${BigInt(locationId)}`),
  )[0]
  const code = str(location?.code ?? '').trim()
  if (!code) return null
  const prefix = buildPrefix(code, date)
  const rows = rowsOf<Row>(
    await tx.execute(
      sql`SELECT COALESCE(MAX(counter), 0) AS max_counter FROM pos_transfer WHERE prefix_number = ${prefix}`,
    ),
  )
  const counter = Number(rows[0]?.max_counter ?? 0) + 1
  return { prefix, counter, number: buildNumber(prefix, counter) }
}

/** A document created for a difference: RET sends a shortage back, ADD records an excess. */
interface ChildDocument {
  kind: 'RET' | 'ADD'
  fromLocationId: string
  toLocationId: string
  lines: Array<{ itemMasterId: string; qty: number }>
  number: DocumentNumber
}

/** The documents the differences call for, numbered; null when a location has no code. */
async function planChildDocuments(
  tx: Database,
  header: Row,
  diffs: readonly ItemDiff[],
  date: Date,
): Promise<ChildDocument[] | null> {
  const sender = str(header.from_location_id)
  const receiver = str(header.to_location_id)
  const wanted = [
    {
      kind: 'RET' as const,
      // Goes back the other way: the receiver returns what never arrived to the sender.
      fromLocationId: receiver,
      toLocationId: sender,
      lines: diffs
        .filter((diff) => diff.short > 0)
        .map((diff) => ({ itemMasterId: diff.itemMasterId, qty: diff.short })),
    },
    {
      kind: 'ADD' as const,
      fromLocationId: sender,
      toLocationId: receiver,
      lines: diffs
        .filter((diff) => diff.excess > 0)
        .map((diff) => ({ itemMasterId: diff.itemMasterId, qty: diff.excess })),
    },
  ].filter((child) => child.lines.length > 0)

  const children: ChildDocument[] = []
  for (const child of wanted) {
    const number = await nextTransferNumber(tx, child.fromLocationId, date)
    if (!number) return null
    children.push({ ...child, number })
  }
  return children
}

/**
 * Writes one child document with its stock rows.
 *
 * - RET stays IN TRANSIT: the goods leave the receiver into the transit location and the admin
 *   resolves the document in the ERP.
 * - ADD is APPROVED at once: the goods are already at the destination, so it posts both the send and
 *   the receipt (four rows per item).
 *
 * Price and item data are copied from the original line and its transit stock row.
 */
async function createChildDocument(
  ctx: Context,
  tx: Database,
  session: TransferSessionInput,
  receipt: Receipt,
  child: ChildDocument,
): Promise<void> {
  const { header, items, transit, date } = receipt
  const transferId = ctx.ids.transfer.next()
  const userId = BigInt(session.userId)
  const isReturn = child.kind === 'RET'
  const note = joinNote(
    buildTransferMarker(child.kind, { ...session, refNumber: str(header.number) }),
    toLatin1(session.note),
  )

  await tx.execute(sql`
    INSERT INTO pos_transfer
      (transfer_id, date, status, from_location_id, to_location_id, note, counter, number,
       approval_1, approval_2, approval_3, approval_4, user_id, prefix_number, approval_1_date,
       approval_3_date, type, company_id, created_at, posted_status, posted_by_id, pdt_doc_type)
    VALUES
      (${transferId}, ${date},
       ${isReturn ? TRANSFER_STATUS_IN_TRANSIT : TRANSFER_STATUS_APPROVED},
       ${BigInt(child.fromLocationId)}, ${BigInt(child.toLocationId)}, ${note},
       ${child.number.counter}, ${child.number.number},
       ${isReturn ? 0n : userId}, 0, ${userId}, 0, ${userId}, ${child.number.prefix},
       ${isReturn ? null : date}, ${date}, ${header.type ?? null}, ${header.company_id ?? null},
       ${toMysqlDateTime(ctx.now())}, 0, 0, ${child.kind})
  `)
  await writeHistory(
    ctx,
    tx,
    session,
    transferId,
    `New transfer document ${child.number.number} created from PDT device ${session.deviceId}.`,
  )

  // Both lookups always find a row: a line comes from the diff of these very rows, and the stock
  // was checked.
  const templates = firstByItem(items)
  const sources = firstByItem(transit)
  const newItems: { templateId: string; itemId: bigint; qty: number }[] = []
  const movements: StockMovement[] = []
  for (const line of child.lines) {
    const template = templates.get(line.itemMasterId)!
    const source = sources.get(line.itemMasterId)!
    const itemId = ctx.ids.item.next()
    newItems.push({ templateId: template.transferItemId, itemId, qty: line.qty })

    const send = [
      { locationId: child.fromLocationId, type: STOCK_TYPE_TRANSFER_OUT, inOut: -1 as const },
      { locationId: source.locationId, type: STOCK_TYPE_TRANSFER_IN, inOut: 1 as const },
    ]
    const receive = [
      { locationId: source.locationId, type: STOCK_TYPE_TRANSFER_OUT, inOut: -1 as const },
      { locationId: child.toLocationId, type: STOCK_TYPE_TRANSFER_IN, inOut: 1 as const },
    ]
    for (const movement of isReturn ? send : [...send, ...receive]) {
      movements.push({
        ...movement,
        sourceStockId: source.stockId,
        stockId: ctx.ids.stock.next(),
        qty: line.qty,
        transferItemId: String(itemId),
      })
    }
  }

  for (const chunk of chunked(newItems)) {
    const rows = sql.join(
      chunk.map(
        (row) => sql`SELECT
          CAST(${BigInt(row.templateId)} AS SIGNED) AS template_id,
          CAST(${row.itemId} AS SIGNED) AS new_id,
          CAST(${row.qty} AS DECIMAL(22,3)) AS new_qty`,
      ),
      sql` UNION ALL `,
    )
    await tx.execute(sql`
      INSERT INTO pos_transfer_item
        (transfer_item_id, transfer_id, item_master_id, qty, price, amount, note, exp_date, type,
         company_id, qty_request, item_barcode, qty_stock, qty_order, qty_approve, qty_checked)
      SELECT
        m.new_id, ${transferId}, t.item_master_id, m.new_qty, t.price,
        ROUND(t.price * m.new_qty, 2), '', t.exp_date, t.type, t.company_id, 0, t.item_barcode,
        0, 0, ${isReturn ? sql`0` : sql`m.new_qty`}, m.new_qty
      FROM (${rows}) m
      STRAIGHT_JOIN pos_transfer_item t ON t.transfer_item_id = m.template_id
    `)
  }
  await copyStockRows(tx, movements, {
    date,
    userId,
    number: child.number.number,
    transferId: String(transferId),
  })
}

const RETRYABLE_ERRORS: readonly string[] = ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK']

function isRetryable(error: unknown): boolean {
  const failure = error as { code?: string; cause?: { code?: string } } | null
  return RETRYABLE_ERRORS.includes(failure?.cause?.code ?? failure?.code ?? '')
}

/** Runs a whole transaction again after a taken document number or a deadlock. */
export async function retryTransaction<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= TRANSACTION_ATTEMPTS || !isRetryable(error)) throw error
    }
  }
}

/** Runs inside the transaction. Every refusal returns before the first write. */
async function receiveTransfer(
  ctx: Context,
  tx: Database,
  session: TransferSessionInput,
  userLocationIds: readonly string[],
): Promise<SyncSessionResult> {
  // FOR UPDATE: an admin approving or cancelling the same document in the ERP waits for us.
  const header = rowsOf<Row>(
    await tx.execute(sql`
      SELECT transfer_id, status, from_location_id, to_location_id, note, number, type, company_id,
             pdt_session_id, pdt_doc_type
      FROM pos_transfer WHERE transfer_id = ${BigInt(session.transferId)} FOR UPDATE
    `),
  )[0]
  // Stays when the document is deleted, see session-record.ts.
  const receivedBefore = (await findSessionRefs(tx, [session.sessionId])).has(session.sessionId)
  if (!header) {
    return receivedBefore
      ? refused(session, 'DOCUMENT_DELETED', DOCUMENT_DELETED_MESSAGE)
      : refused(session, 'TRANSFER_NOT_FOUND', 'Dokumen transfer tidak ditemukan.')
  }

  const items = await readTransferItems(tx, [session.transferId])
  const sent = sumByItem(items)
  const number = str(header.number)

  // The replay check comes BEFORE the status check: a received document is no longer IN TRANSIT.
  const note = str(header.note ?? '')
  if (
    receivedBefore ||
    str(header.pdt_session_id ?? '') === session.sessionId ||
    hasReceiveMarker(note, session.sessionId)
  ) {
    return str(header.status) === TRANSFER_STATUS_CANCELED
      ? refused(session, 'DOCUMENT_CANCELED', documentCanceledMessage(number))
      : accepted(session, number, sent, 'IDEMPOTENT_REPLAY', 'Dokumen sudah pernah diterima.')
  }
  // A return is refused here too: a device may have downloaded it before the pull left it out.
  const isReturn = str(header.pdt_doc_type ?? '') === 'RET' || isReturnNote(note)
  if (str(header.status) !== TRANSFER_STATUS_IN_TRANSIT || isReturn) {
    return refused(
      session,
      'TRANSFER_CLOSED',
      'Transfer ini sudah diterima, dibatalkan, atau diurus admin di ERP.',
    )
  }
  // Checked AFTER the status, as for a PO: a closed document keeps its permanent answer even when
  // the access was taken back too.
  if (!userLocationIds.includes(str(header.to_location_id))) {
    return refused(
      session,
      LOCATION_FORBIDDEN_CODE,
      'Kamu tidak punya akses ke lokasi tujuan dokumen ini.',
    )
  }

  const scanned = sumByItem(session.lines)
  const unknownItem = notOnDocument(sent, scanned).length > 0
  if (unknownItem || !sameQuantities(sent, sumByItem(session.expected))) {
    return refused(
      session,
      TRANSFER_CHANGED_CODE,
      'Isi dokumen diubah admin. Periksa ulang hasil scan lalu kirim lagi.',
    )
  }

  const transit = await readTransitRows(tx, [session.transferId])
  if (!isStockComplete(items, transit)) {
    return refused(
      session,
      TRANSFER_BLOCKED_CODE,
      'Stok transit dokumen ini tidak lengkap di ERP. Hubungi admin.',
    )
  }

  const diffs = diffQuantities(sent, scanned)
  const received = sanitizeReceiveDate(session.receiveDate, ctx.now())
  const children = await planChildDocuments(tx, header, diffs, received.parsed)
  if (!children) {
    return refused(
      session,
      TRANSFER_BLOCKED_CODE,
      'Kode lokasi belum diisi di ERP, nomor dokumen selisih tidak bisa dibuat. Hubungi admin.',
    )
  }

  const receipt: Receipt = { header, items, transit, diffs, date: received.value }
  await approveOriginal(ctx, tx, session, receipt)
  for (const child of children) {
    await createChildDocument(ctx, tx, session, receipt, child)
  }

  const created = children.map(
    (child) => `${child.kind === 'RET' ? 'retur' : 'tambahan'} ${child.number.number}`,
  )
  const message = created.length
    ? `Transfer diterima. Dibuat dokumen ${created.join(' dan ')}.`
    : 'Transfer berhasil diterima.'
  return accepted(session, number, sent, 'OK', message)
}

/**
 * Receives the finalized transfer sessions of one device, one at a time, in the order sent. Same
 * rules as `syncPush`: each session is answered on its own, and an unexpected error is temporary.
 */
export async function syncTransferPush(
  input: TransferPushInput,
  options: TransferSyncOptions = {},
): Promise<PushResult> {
  const appIdx = options.pdtAppIdx ?? serverEnv.pdtAppIdx
  const ctx: Context = {
    db: options.db ?? getDb(),
    now: options.now ?? (() => new Date()),
    appIdx,
    ids: generatorsFor(appIdx),
  }

  const { revoked, refusal } = await authorizeDevice(input, ctx.db)
  if (refusal) return refusal
  if (!(await hasPdtColumns(ctx.db))) return schemaRefusal(input.sessions, revoked)

  const accessByUser = await getLocationIdsByUser(
    [...new Set(input.sessions.map((session) => session.userId))],
    ctx.db,
  )

  const results: SyncSessionResult[] = []
  for (const session of input.sessions) {
    try {
      const write = () =>
        retryTransaction(() =>
          ctx.db.transaction((tx) =>
            receiveTransfer(ctx, tx, session, accessByUser.get(session.userId) ?? []),
          ),
        )
      // A document number is needed only when a difference creates a document. Without one the
      // shared numbering lock is not taken, so a big receipt does not hold up all the others. A
      // session whose `expected` no longer matches the ERP document is refused before any number.
      const needsNumber = !sameQuantities(sumByItem(session.expected), sumByItem(session.lines))
      // The limiter is shared with syncPush: both draw on the same connection pool.
      const ran = await sessionLimiter.run(() =>
        withNamedLock(`stockops:trf:${session.transferId}`, () =>
          needsNumber ? withNamedLock(NUMBERING_LOCK, write) : write(),
        ),
      )
      results.push(ran.value)
      if (ran.value.status === 'FAILED') {
        log.warn({ sessionId: session.sessionId, code: ran.value.code }, 'transfer tidak diterima')
      }
    } catch (error) {
      log.error({ err: error, sessionId: session.sessionId }, 'transfer gagal diproses')
      results.push(
        refused(
          session,
          'SERVER_ERROR',
          withReference('Kesalahan server saat menerima transfer. Coba kirim ulang.', error),
        ),
      )
    }
  }

  log.info({ deviceId: input.deviceId, sessions: results.length }, 'push transfer selesai')
  return { results, revoked, serverTime: new Date().toISOString() }
}
