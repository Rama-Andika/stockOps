/**
 * Receiving a transfer document. Unlike a PO receipt, which only creates a DRAFT for the admin,
 * this FINISHES the ERP's own document: it approves it and moves the stock out of the transit
 * location, so every write happens in one transaction or not at all.
 */

import { sql } from 'drizzle-orm'
import { getDb, withNamedLock, type Database } from '~/server/db/client'
import { documentHistory } from '~/server/db/schema'
import { rowsOf, str } from '~/server/db/rows'
import { serverEnv } from '~/server/env'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { checkCredentialRevocations, UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { getLocationIdsByUser } from '~/server/services/location-access'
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
  RETURN_MARKER,
  buildTransferMarker,
  hasReceiveMarker,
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

/** The ERP numbers its own documents without that lock, so a collision is retried this often. */
const NUMBER_ATTEMPTS = 3

interface Generators {
  stock: IdGenerator
  history: IdGenerator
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
  ids: Generators
}

// One set of generators per process, so two concurrent requests never mint the same id.
const generators = new Map<number, Generators>()

function generatorsFor(appIdx: number): Generators {
  let entry = generators.get(appIdx)
  if (!entry) {
    entry = {
      stock: new IdGenerator(appIdx),
      history: new IdGenerator(appIdx),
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
  const excessTotal = dec2(lines.reduce((total, line) => total + line.excess, 0))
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
 * A new stock row made from an existing one: the item, unit and price stay, only the movement
 * changes. Done in SQL so decimals and dates never pass through JavaScript.
 */
async function copyStockRow(
  db: Database,
  sourceStockId: string,
  row: {
    stockId: bigint
    locationId: string
    type: number
    inOut: 1 | -1
    qty: number
    date: string
    userId: bigint
    number: string
    transferId: string
    transferItemId: string
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO pos_stock
      (stock_id, location_id, type, qty, price, total, item_master_id, item_code, item_barcode,
       item_name, unit_id, unit, in_out, date, user_id, no_faktur, incoming_id, retur_id,
       transfer_id, transfer_in_id, adjustment_id, opname_id, sales_detail_id, type_item,
       receive_item_id, retur_item_id, transfer_item_id, adjustment_item_id, company_id,
       costing_id, costing_item_id, repack_id, repack_item_id, lot_number, expired_date, status,
       owner_id, owner_detail_id)
    SELECT
      ${row.stockId}, ${BigInt(row.locationId)}, ${row.type}, ${row.qty}, price,
      ROUND(price * ${row.qty}, 2), item_master_id, item_code, item_barcode, item_name, unit_id,
      unit, ${row.inOut}, ${row.date}, ${row.userId}, ${row.number}, incoming_id, retur_id,
      ${BigInt(row.transferId)}, transfer_in_id, adjustment_id, opname_id, sales_detail_id,
      type_item, receive_item_id, retur_item_id, ${BigInt(row.transferItemId)}, adjustment_item_id,
      company_id, costing_id, costing_item_id, repack_id, repack_item_id, lot_number, expired_date,
      status, owner_id, owner_detail_id
    FROM pos_stock WHERE stock_id = ${BigInt(sourceStockId)}
  `)
}

/** One line in the ERP's history of a transfer, so an admin sees that a device touched it. */
async function writeHistory(
  ctx: Context,
  tx: Database,
  session: TransferSessionInput,
  transferId: bigint,
  description: string,
): Promise<void> {
  await tx.insert(documentHistory).values({
    documentHistoryId: ctx.ids.history.next(),
    type: HISTORY_TYPE_TRANSFER,
    userId: BigInt(session.userId),
    employeeId: BigInt(0),
    description,
    refId: transferId,
    date: toMysqlDateTime(ctx.now()),
  })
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
        date = ${date}, note = ${note}
    WHERE transfer_id = ${transferId}
  `)
  await writeHistory(
    ctx,
    tx,
    session,
    transferId,
    `Transfer document ${str(header.number)} received from PDT device ${session.deviceId}.`,
  )

  for (const diff of diffs) {
    const rows = items.filter((item) => item.itemMasterId === diff.itemMasterId)
    const approved = allocate(
      rows.map((row) => Number(row.qty)),
      diff.received,
    )
    for (const [index, row] of rows.entries()) {
      await tx.execute(sql`
        UPDATE pos_transfer_item SET qty_approve = ${approved[index] ?? 0}
        WHERE transfer_item_id = ${BigInt(row.transferItemId)}
      `)
    }
  }

  // shortcut: two statements per line; batch them if documents of thousands of lines appear.
  const destination = str(header.to_location_id)
  for (const source of transit) {
    const movement = {
      qty: Number(source.qty),
      date,
      userId,
      number: str(header.number),
      transferId: session.transferId,
      transferItemId: source.transferItemId,
    }
    await copyStockRow(tx, source.stockId, {
      ...movement,
      stockId: ctx.ids.stock.next(),
      locationId: source.locationId,
      type: STOCK_TYPE_TRANSFER_OUT,
      inOut: -1,
    })
    await copyStockRow(tx, source.stockId, {
      ...movement,
      stockId: ctx.ids.stock.next(),
      locationId: destination,
      type: STOCK_TYPE_TRANSFER_IN,
      inOut: 1,
    })
  }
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
       approval_3_date, type, company_id, created_at, posted_status, posted_by_id)
    VALUES
      (${transferId}, ${date},
       ${isReturn ? TRANSFER_STATUS_IN_TRANSIT : TRANSFER_STATUS_APPROVED},
       ${BigInt(child.fromLocationId)}, ${BigInt(child.toLocationId)}, ${note},
       ${child.number.counter}, ${child.number.number},
       ${isReturn ? 0n : userId}, 0, ${userId}, 0, ${userId}, ${child.number.prefix},
       ${isReturn ? null : date}, ${date}, ${header.type ?? null}, ${header.company_id ?? null},
       ${toMysqlDateTime(ctx.now())}, 0, 0)
  `)
  await writeHistory(
    ctx,
    tx,
    session,
    transferId,
    `New transfer document ${child.number.number} created from PDT device ${session.deviceId}.`,
  )

  for (const line of child.lines) {
    // Both exist: the line comes from the diff of these very rows, and the stock was checked.
    const template = items.find((item) => item.itemMasterId === line.itemMasterId)!
    const source = transit.find((stock) => stock.itemMasterId === line.itemMasterId)!
    const itemId = ctx.ids.item.next()

    await tx.execute(sql`
      INSERT INTO pos_transfer_item
        (transfer_item_id, transfer_id, item_master_id, qty, price, amount, note, exp_date, type,
         company_id, qty_request, item_barcode, qty_stock, qty_order, qty_approve, qty_checked)
      SELECT
        ${itemId}, ${transferId}, item_master_id, ${line.qty}, price,
        ROUND(price * ${line.qty}, 2), '', exp_date, type, company_id, 0, item_barcode, 0, 0,
        ${isReturn ? 0 : line.qty}, ${line.qty}
      FROM pos_transfer_item WHERE transfer_item_id = ${BigInt(template.transferItemId)}
    `)

    const send = [
      { locationId: child.fromLocationId, type: STOCK_TYPE_TRANSFER_OUT, inOut: -1 as const },
      { locationId: source.locationId, type: STOCK_TYPE_TRANSFER_IN, inOut: 1 as const },
    ]
    const receive = [
      { locationId: source.locationId, type: STOCK_TYPE_TRANSFER_OUT, inOut: -1 as const },
      { locationId: child.toLocationId, type: STOCK_TYPE_TRANSFER_IN, inOut: 1 as const },
    ]
    for (const movement of isReturn ? send : [...send, ...receive]) {
      await copyStockRow(tx, source.stockId, {
        ...movement,
        stockId: ctx.ids.stock.next(),
        qty: line.qty,
        date,
        userId,
        number: child.number.number,
        transferId: String(transferId),
        transferItemId: String(itemId),
      })
    }
  }
}

function isDuplicateKey(error: unknown): boolean {
  const failure = error as { code?: string; cause?: { code?: string } } | null
  return failure?.code === 'ER_DUP_ENTRY' || failure?.cause?.code === 'ER_DUP_ENTRY'
}

/** Runs a whole transaction again when the document number it picked was taken meanwhile. */
async function retryOnTakenNumber<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= NUMBER_ATTEMPTS || !isDuplicateKey(error)) throw error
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
      SELECT transfer_id, status, from_location_id, to_location_id, note, number, type, company_id
      FROM pos_transfer WHERE transfer_id = ${BigInt(session.transferId)} FOR UPDATE
    `),
  )[0]
  if (!header) return refused(session, 'TRANSFER_NOT_FOUND', 'Dokumen transfer tidak ditemukan.')

  const items = await readTransferItems(tx, [session.transferId])
  const sent = sumByItem(items)
  const number = str(header.number)

  // The replay check comes BEFORE the status check: a received document is no longer IN TRANSIT.
  if (hasReceiveMarker(str(header.note ?? ''), session.sessionId)) {
    return accepted(session, number, sent, 'IDEMPOTENT_REPLAY', 'Dokumen sudah pernah diterima.')
  }
  if (!userLocationIds.includes(str(header.to_location_id))) {
    return refused(
      session,
      LOCATION_FORBIDDEN_CODE,
      'Kamu tidak punya akses ke lokasi tujuan dokumen ini.',
    )
  }
  // A return is refused here too: a device may have downloaded it before the pull left it out.
  const isReturn = str(header.note ?? '').includes(RETURN_MARKER)
  if (str(header.status) !== TRANSFER_STATUS_IN_TRANSIT || isReturn) {
    return refused(
      session,
      'TRANSFER_CLOSED',
      'Transfer ini sudah diterima, dibatalkan, atau diurus admin di ERP.',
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
  const ctx: Context = {
    db: options.db ?? getDb(),
    now: options.now ?? (() => new Date()),
    ids: generatorsFor(options.pdtAppIdx ?? serverEnv.pdtAppIdx),
  }

  const revoked = await checkCredentialRevocations(input.credentials, ctx.db)
  const revokedIds = new Set(revoked.map((entry) => entry.userId))
  if (!input.credentials.some((credential) => !revokedIds.has(credential.userId))) {
    log.warn(
      { deviceId: input.deviceId, sessions: input.sessions.length },
      'perangkat tidak berwenang',
    )
    return {
      results: input.sessions.map((session) =>
        refused(session, 'UNAUTHORIZED', UNAUTHORIZED_MESSAGE),
      ),
      revoked,
      serverTime: new Date().toISOString(),
    }
  }

  const accessByUser = await getLocationIdsByUser(
    [...new Set(input.sessions.map((session) => session.userId))],
    ctx.db,
  )

  const results: SyncSessionResult[] = []
  for (const session of input.sessions) {
    try {
      // The limiter is shared with syncPush: both draw on the same connection pool.
      const ran = await sessionLimiter.run(() =>
        withNamedLock(`stockops:trf:${session.transferId}`, () =>
          withNamedLock(NUMBERING_LOCK, () =>
            retryOnTakenNumber(() =>
              ctx.db.transaction((tx) =>
                receiveTransfer(ctx, tx, session, accessByUser.get(session.userId) ?? []),
              ),
            ),
          ),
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
