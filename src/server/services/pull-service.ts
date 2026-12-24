import { and, eq, gt, sql } from 'drizzle-orm'
import { getDb, type Database } from '~/server/db/client'
import { memoize } from '~/server/db/cache'
import { rowsOf, str } from '~/server/db/rows'
import { segment, segmentDetail } from '~/server/db/schema'
import { onlyLocationSegment, getLocationIdsByUser } from '~/server/services/location-access'
import {
  UNAUTHORIZED_MESSAGE,
  assertAuthorizedDevice,
  findAuthorizedUserIds,
} from '~/server/services/auth-service'
import {
  isStockComplete,
  readTransferItems,
  readTransitRows,
} from '~/server/services/transfer-stock'
import { hasPdtColumns } from '~/server/db/pdt-columns'
import { normalizeLocationIds } from '~/core/access/location-ids'
import { RETURN_MARKER, RETURN_MARKER_STRIPPED } from '~/core/transfer/note'
import {
  PULLABLE_PURCHASE_STATUS,
  RECEIVE_STATUS_CANCELED,
  TRANSFER_STATUS_IN_TRANSIT,
} from '~/core/contracts/constants'
import type { PullCell, PullInput, PullKind, PullResult } from '~/core/contracts/schemas'

const RECEIVED_AGGREGATE_CACHE_KEY = 'receivedAggregate'
const RECEIVED_AGGREGATE_TTL_MS = 10_000

type Row = Record<string, unknown>

/** What one pull may send. */
export interface PullScope {
  /** Locations whose POs may be sent. Empty means: send no PO at all, never "send everything". */
  locationIds: readonly string[]
}

/**
 * `<column> IN (...)` over the scope. Callers return early when the list is empty. `column` is always
 * a literal written in this file, never input, which is why it may go in as raw SQL.
 */
function inLocations(scope: PullScope, column = 'p.location_id') {
  const ids = scope.locationIds.map((id) => sql`${BigInt(id)}`)
  return sql`${sql.raw(column)} IN (${sql.join(ids, sql`, `)})`
}

/**
 * One page request. `limit` is how many rows to FETCH: a keyset page asks for one more than the
 * device wants, and that extra row is only there to say "there is more".
 */
interface Page {
  offset: number
  limit: number
  /** Key of the last row the device has; `null` pages by `offset` (and counts, for `total`). */
  after: string | null
}

/**
 * ` AND <column> > <after>` for a keyset page, nothing for an `OFFSET` page. `column` is always a
 * literal written in this file, never input, which is why it may go in as raw SQL.
 */
function afterClause(column: string, page: Page) {
  return page.after === null ? sql`` : sql` AND ${sql.raw(column)} > ${BigInt(page.after)}`
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

/**
 * Qty already received per PO item, summed over ALL documents and devices — the figure the
 * device needs to show real progress and to warn about over-receive before a push.
 *
 * Only the lines of POs that a download sends (status CHECKED) are summed. The sum used to cover
 * every receipt line of the whole history, of which a device never sees the biggest part: on 600
 * thousand receipt lines it came to 200 thousand entries and about 125 MB in this Map. Now it is
 * the size of the open POs. The item is filtered as well as the PO line because pos_receive_item
 * has an index on item_master_id and none on purchase_item_id; the same assumption as in
 * syncPush holds: a receipt line carries the item of its PO line (scripts/sql/stockops-indexes-check.sql).
 *
 * Cached for a few seconds because one chunked pull asks for it on every chunk; the cost is
 * that a PO list may be a moment behind a colleague's just-synced delivery.
 */
export async function getReceivedAggregate(db: Database = getDb()): Promise<Map<string, string>> {
  return memoize(RECEIVED_AGGREGATE_CACHE_KEY, RECEIVED_AGGREGATE_TTL_MS, async () => {
    const rows = rowsOf<Row>(
      await db.execute(sql`
        SELECT purchase_item_id, SUM(qty) AS received_qty
        FROM pos_receive_item
        WHERE purchase_item_id <> 0
          AND NOT EXISTS (
            SELECT 1 FROM pos_receive r
            WHERE r.receive_id = pos_receive_item.receive_id
              AND r.status = ${RECEIVE_STATUS_CANCELED}
          )
          AND item_master_id IN (
            SELECT pi.item_master_id
            FROM pos_purchase_item pi
            JOIN pos_purchase p ON p.purchase_id = pi.purchase_id
            WHERE p.status = ${PULLABLE_PURCHASE_STATUS}
          )
          AND purchase_item_id IN (
            SELECT pi.purchase_item_id
            FROM pos_purchase_item pi
            JOIN pos_purchase p ON p.purchase_id = pi.purchase_id
            WHERE p.status = ${PULLABLE_PURCHASE_STATUS}
          )
        GROUP BY purchase_item_id
      `),
    )
    const map = new Map<string, string>()
    for (const row of rows) {
      map.set(str(row.purchase_item_id), str(row.received_qty ?? '0'))
    }
    return map
  })
}

async function count(db: Database, query: ReturnType<typeof sql>): Promise<number> {
  const rows = rowsOf<Row>(await db.execute(query))
  return Number(rows[0]?.total ?? 0)
}

interface Chunk {
  rows: Row[]
  total: number
}

async function loadPurchases(db: Database, page: Page, scope: PullScope): Promise<Chunk> {
  if (scope.locationIds.length === 0) return { rows: [], total: 0 }
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT p.purchase_id, p.number, p.status, p.vendor_id,
             COALESCE(v.name, '') AS vendor_name,
             p.location_id, p.user_id, p.company_id, p.purch_date, p.total_amount
      FROM pos_purchase p
      LEFT JOIN vendor v ON v.vendor_id = p.vendor_id
      WHERE p.status = ${PULLABLE_PURCHASE_STATUS} AND ${inLocations(scope)}${afterClause('p.purchase_id', page)}
      ORDER BY p.purchase_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null
      ? await count(
          db,
          sql`
            SELECT COUNT(*) AS total
            FROM pos_purchase p
            WHERE p.status = ${PULLABLE_PURCHASE_STATUS} AND ${inLocations(scope)}
          `,
        )
      : 0
  return { rows, total }
}

async function loadPurchaseItems(db: Database, page: Page, scope: PullScope): Promise<Chunk> {
  if (scope.locationIds.length === 0) return { rows: [], total: 0 }
  const received = await getReceivedAggregate(db)
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT pi.purchase_item_id, pi.purchase_id, pi.item_master_id, pi.qty, pi.uom_id
      FROM pos_purchase_item pi
      JOIN pos_purchase p ON p.purchase_id = pi.purchase_id
      WHERE p.status = ${PULLABLE_PURCHASE_STATUS} AND ${inLocations(scope)}${afterClause('pi.purchase_item_id', page)}
      ORDER BY pi.purchase_item_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null
      ? await count(
          db,
          sql`
            SELECT COUNT(*) AS total
            FROM pos_purchase_item pi
            JOIN pos_purchase p ON p.purchase_id = pi.purchase_id
            WHERE p.status = ${PULLABLE_PURCHASE_STATUS} AND ${inLocations(scope)}
          `,
        )
      : 0
  // receivedQty is retrieved from aggregate cache (not per row) to keep it fast.
  for (const row of rows) {
    row.received_qty = received.get(str(row.purchase_item_id)) ?? '0.00'
  }
  return { rows, total }
}

/**
 * Active items, plus inactive ones that are on their way in a transfer: those goods have already
 * been sent, so the operator must be able to scan them.
 */
function pullableItem() {
  return sql`(is_active = 1 OR item_master_id IN (
    SELECT ti.item_master_id
    FROM pos_transfer_item ti
    JOIN pos_transfer t ON t.transfer_id = ti.transfer_id
    WHERE t.status = ${TRANSFER_STATUS_IN_TRANSIT}
  ))`
}

async function loadItems(db: Database, page: Page): Promise<Chunk> {
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT item_master_id, code, barcode, barcode_2, barcode_3, name,
             uom_stock_id, uom_purchase_id
      FROM pos_item_master
      WHERE ${pullableItem()}${afterClause('item_master_id', page)}
      ORDER BY item_master_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null
      ? await count(db, sql`SELECT COUNT(*) AS total FROM pos_item_master WHERE ${pullableItem()}`)
      : 0
  return { rows, total }
}

/**
 * A return is left out: receiving it short would only create a return of the return. It is told by
 * the StockOps column where that exists, and by its note for documents older than the column.
 */
const receivableTransfer = (scope: PullScope, hasColumns: boolean) => sql`
  t.status = ${TRANSFER_STATUS_IN_TRANSIT} AND ${inLocations(scope, 't.to_location_id')}
  AND COALESCE(t.note, '') NOT LIKE ${`%${RETURN_MARKER}%`}
  AND COALESCE(t.note, '') NOT LIKE ${`%${RETURN_MARKER_STRIPPED}%`}
  ${hasColumns ? sql`AND COALESCE(t.pdt_doc_type, '') <> 'RET'` : sql``}
`

async function loadTransfers(db: Database, page: Page, scope: PullScope): Promise<Chunk> {
  if (scope.locationIds.length === 0) return { rows: [], total: 0 }
  const where = receivableTransfer(scope, await hasPdtColumns(db))
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT t.transfer_id, t.number, t.date AS transfer_date, t.to_location_id,
             COALESCE(l.name, '') AS from_location_name
      FROM pos_transfer t
      LEFT JOIN pos_location l ON l.location_id = t.from_location_id
      WHERE ${where}${afterClause('t.transfer_id', page)}
      ORDER BY t.transfer_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null
      ? await count(db, sql`SELECT COUNT(*) AS total FROM pos_transfer t WHERE ${where}`)
      : 0

  // One read for the lines and one for the transit stock of the whole chunk.
  const ids = rows.map((row) => str(row.transfer_id))
  const items = await readTransferItems(db, ids)
  const transit = await readTransitRows(db, ids)
  for (const row of rows) {
    const id = str(row.transfer_id)
    row.locked = !isStockComplete(
      items.filter((item) => item.transferId === id),
      transit.filter((stock) => stock.transferId === id),
    )
  }
  return { rows, total }
}

async function loadTransferItems(db: Database, page: Page, scope: PullScope): Promise<Chunk> {
  if (scope.locationIds.length === 0) return { rows: [], total: 0 }
  const hasColumns = await hasPdtColumns(db)
  const from = sql`
    FROM pos_transfer_item ti
    JOIN pos_transfer t ON t.transfer_id = ti.transfer_id
    LEFT JOIN pos_item_master i ON i.item_master_id = ti.item_master_id
    WHERE ${receivableTransfer(scope, hasColumns)}
  `
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT ti.transfer_item_id, ti.transfer_id, ti.item_master_id, ti.qty, i.uom_stock_id
      ${from}${afterClause('ti.transfer_item_id', page)}
      ORDER BY ti.transfer_item_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total = page.after === null ? await count(db, sql`SELECT COUNT(*) AS total ${from}`) : 0
  return { rows, total }
}

async function loadUnits(db: Database, page: Page): Promise<Chunk> {
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT uom_id, unit FROM pos_unit
      WHERE 1 = 1${afterClause('uom_id', page)}
      ORDER BY uom_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null ? await count(db, sql`SELECT COUNT(*) AS total FROM pos_unit`) : 0
  return { rows, total }
}

async function loadVendors(db: Database, page: Page): Promise<Chunk> {
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT vendor_id, code, name, due_date
      FROM vendor
      WHERE 1 = 1${afterClause('vendor_id', page)}
      ORDER BY vendor_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total = page.after === null ? await count(db, sql`SELECT COUNT(*) AS total FROM vendor`) : 0
  return { rows, total }
}

async function loadVendorItems(db: Database, page: Page): Promise<Chunk> {
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT vendor_item_id, vendor_id, item_master_id, uom_purchase, conv_qty
      FROM pos_vendor_item
      WHERE 1 = 1${afterClause('vendor_item_id', page)}
      ORDER BY vendor_item_id
      LIMIT ${page.limit} OFFSET ${page.offset}
    `),
  )
  const total =
    page.after === null ? await count(db, sql`SELECT COUNT(*) AS total FROM pos_vendor_item`) : 0
  return { rows, total }
}

async function loadLocations(db: Database, page: Page): Promise<Chunk> {
  // `0n` for an OFFSET page keeps the old filter (location_id > 0); a keyset page starts after its key.
  const firstAfter = BigInt(page.after ?? '0')
  const rows = await db
    .select({ locationId: segmentDetail.locationId, name: sql<string>`MIN(${segmentDetail.name})` })
    .from(segmentDetail)
    .innerJoin(segment, eq(segment.segmentId, segmentDetail.segmentId))
    .where(and(onlyLocationSegment(), gt(segmentDetail.locationId, firstAfter)))
    .groupBy(segmentDetail.locationId)
    .orderBy(segmentDetail.locationId)
    .limit(page.limit)
    .offset(page.offset)
  const total =
    page.after === null
      ? Number(
          (
            await db
              .select({ total: sql<number>`COUNT(DISTINCT ${segmentDetail.locationId})` })
              .from(segmentDetail)
              .innerJoin(segment, eq(segment.segmentId, segmentDetail.segmentId))
              .where(and(onlyLocationSegment(), gt(segmentDetail.locationId, 0n)))
          )[0]?.total ?? 0,
        )
      : 0
  return { rows: rows as unknown as Row[], total }
}

function mapRow(kind: PullKind, row: Row): Record<string, PullCell> {
  switch (kind) {
    case 'purchases':
      return {
        purchaseId: str(row.purchase_id),
        number: nullableStr(row.number),
        status: nullableStr(row.status),
        vendorId: str(row.vendor_id),
        vendorName: str(row.vendor_name),
        locationId: str(row.location_id),
        userId: str(row.user_id),
        companyId: str(row.company_id),
        purchDate: nullableStr(row.purch_date),
        totalAmount: str(row.total_amount ?? '0.00'),
      }
    case 'purchaseItems':
      return {
        purchaseItemId: str(row.purchase_item_id),
        purchaseId: str(row.purchase_id),
        itemMasterId: str(row.item_master_id),
        qty: str(row.qty ?? '0'),
        uomId: str(row.uom_id),
        receivedQty: str(row.received_qty ?? '0'),
      }
    case 'items':
      return {
        itemMasterId: str(row.item_master_id),
        code: nullableStr(row.code),
        barcode: nullableStr(row.barcode),
        barcode2: nullableStr(row.barcode_2),
        barcode3: nullableStr(row.barcode_3),
        name: str(row.name),
        uomStockId: str(row.uom_stock_id),
        uomPurchaseId: str(row.uom_purchase_id),
      }
    case 'units':
      return { uomId: str(row.uom_id), unit: str(row.unit) }
    case 'vendors':
      return {
        vendorId: str(row.vendor_id),
        code: nullableStr(row.code),
        name: str(row.name),
        dueDate: row.due_date === null || row.due_date === undefined ? null : str(row.due_date),
      }
    case 'vendorItems':
      return {
        vendorItemId: str(row.vendor_item_id),
        vendorId: str(row.vendor_id),
        itemMasterId: str(row.item_master_id),
        uomPurchase: str(row.uom_purchase),
        convQty: str(row.conv_qty ?? '0'),
      }
    case 'locations':
      return { locationId: str(row.locationId), name: str(row.name) }
    case 'transfers':
      return {
        transferId: str(row.transfer_id),
        number: nullableStr(row.number),
        transferDate: nullableStr(row.transfer_date),
        locationId: str(row.to_location_id),
        fromLocationName: str(row.from_location_name),
        locked: row.locked === true,
      }
    case 'transferItems':
      return {
        transferItemId: str(row.transfer_item_id),
        transferId: str(row.transfer_id),
        itemMasterId: str(row.item_master_id),
        qty: str(row.qty ?? '0'),
        uomId: str(row.uom_stock_id),
      }
    default:
      return row as Record<string, PullCell>
  }
}

const LOADERS: Record<PullKind, (db: Database, page: Page, scope: PullScope) => Promise<Chunk>> = {
  purchases: loadPurchases,
  purchaseItems: loadPurchaseItems,
  items: loadItems,
  units: loadUnits,
  vendors: loadVendors,
  vendorItems: loadVendorItems,
  locations: loadLocations,
  transfers: loadTransfers,
  transferItems: loadTransferItems,
}

/** The field of a mapped row that is the paging key (the same column the query orders by). */
const KEY_FIELD: Record<PullKind, string> = {
  purchases: 'purchaseId',
  purchaseItems: 'purchaseItemId',
  items: 'itemMasterId',
  units: 'uomId',
  vendors: 'vendorId',
  vendorItems: 'vendorItemId',
  locations: 'locationId',
  transfers: 'transferId',
  transferItems: 'transferItemId',
}

/**
 * One chunk of a download, for master data as well as for receivable POs. Chunked because a
 * first pull covers around 50k master items, far more than one response can carry over a
 * warehouse connection.
 *
 * Sent POs (and their items) are limited to `scope.locationIds` and status CHECKED; an empty
 * scope sends no PO at all. Other kinds (master data) are not filtered by location.
 *
 * Two ways to page. Without `after` it pages by `offset` and counts, exactly as before; this is
 * what an older device sends. With `after` (the key of the last row the device has) it pages by key:
 * no OFFSET to skip over (the cost of a chunk no longer grows with its position) and no COUNT. Keyset
 * is also the only way that cannot lose a row when the ERP deactivates or deletes one in the middle
 * of a download, which shifts every later OFFSET by one.
 */
export async function pullChunk(
  kind: PullKind,
  offset: number,
  limit: number,
  scope: PullScope,
  db: Database = getDb(),
  after: string | null = null,
): Promise<PullResult> {
  const loader = LOADERS[kind]
  if (!loader) throw new Error(`Jenis pull tidak dikenal: ${kind}`)
  const keyset = after !== null
  // A keyset page fetches one row more than asked: its presence is the only "there is more" signal.
  const page: Page = {
    offset: keyset ? 0 : offset,
    limit: keyset ? limit + 1 : limit,
    after,
  }
  const { rows, total } = await loader(db, page, scope)
  const kept = keyset && rows.length > limit ? rows.slice(0, limit) : rows
  const mapped = kept.map((row) => mapRow(kind, row))
  const last = mapped[mapped.length - 1]
  const lastKey = last === undefined ? null : String(last[KEY_FIELD[kind]])
  const pulledAt = new Date().toISOString()

  if (keyset) {
    return {
      kind,
      offset: 0,
      nextOffset: null,
      nextAfter: rows.length > limit ? lastKey : null,
      total, // 0: a keyset page does not count
      rows: mapped,
      pulledAt,
    }
  }
  const nextOffset = offset + mapped.length
  const hasMore = !(mapped.length === 0 || nextOffset >= total)
  return {
    kind,
    offset,
    nextOffset: hasMore ? nextOffset : null,
    nextAfter: hasMore ? lastKey : null,
    total,
    rows: mapped,
    pulledAt,
  }
}

/** The kinds whose rows depend on the caller's locations. Every other kind is plain master data. */
const SCOPED_KINDS: readonly PullKind[] = [
  'purchases',
  'purchaseItems',
  'transfers',
  'transferItems',
]

/**
 * The locations a pull may send: the union of what every STILL-VALID cached user of the device may
 * work in. A pull is made per device, not per user, because one PDT is shared between operators
 * and each of them must find their own POs offline; the device then narrows the list per signed-in
 * user. Throws the "not authenticated" error when no cached credential is valid any more.
 * The over-receive list uses the same rule.
 */
export async function resolvePullScope(
  credentials: PullInput['credentials'],
  db: Database = getDb(),
): Promise<PullScope> {
  const userIds = await findAuthorizedUserIds(credentials, db)
  if (userIds.length === 0) throw new Error(UNAUTHORIZED_MESSAGE)
  const byUser = await getLocationIdsByUser(userIds, db)
  return { locationIds: normalizeLocationIds([...byUser.values()].flat()) }
}

/**
 * One chunk for one device: authenticates the device, works out the locations it may receive and
 * pulls. Master data kinds only need the authentication, so they skip the location lookup, which
 * would otherwise run for every one of the ~100 chunks of an item download.
 */
export async function pullForDevice(input: PullInput, db: Database = getDb()): Promise<PullResult> {
  let scope: PullScope = { locationIds: [] }
  if (SCOPED_KINDS.includes(input.kind)) {
    scope = await resolvePullScope(input.credentials, db)
  } else {
    await assertAuthorizedDevice(input.credentials, db)
  }
  return pullChunk(input.kind, input.offset, input.limit, scope, db, input.after ?? null)
}
