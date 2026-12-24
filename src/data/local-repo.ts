import {
  getOfflineDb,
  type LocalCredential,
  type LocalItem,
  type LocalLocation,
  type LocalPurchase,
  type LocalPurchaseItem,
  type LocalSession,
  type LocalSessionItem,
  type LocalSyncLogEntry,
  type LocalUnit,
  type LocalVendor,
  type LocalVendorItem,
  type StockOpsDb,
} from '~/data/local-db'
import {
  clearLog,
  countLogEntries,
  countProblemLogEntries,
  pruneLog,
  recentLogEntries,
  writeLogEntry,
} from '~/data/diag-log'
import { newUuid } from '~/core/identity/uuid'
import { toLocalDateTime } from '~/core/receiving/receive-date'
import { normalizeLocationIds, sameLocationIds } from '~/core/access/location-ids'
import {
  ACCESS_RETRY_BACKOFF_MS,
  BACKOFF_CODES,
  LOCATION_FORBIDDEN_CODE,
  TRANSFER_STATUS_APPROVED,
  TRANSFER_STATUS_IN_TRANSIT,
  PURCHASE_COVERAGE_META_KEY,
  PURCHASES_PULLED_AT_META_KEY,
  PURCHASES_STALE_META_KEY,
  SESSION_STATUS,
  USER_LOCATIONS_KNOWN_META_PREFIX,
  type SessionStatus,
} from '~/core/contracts/constants'
import type { DiagEntryInput } from '~/core/contracts/diag-events'
import type { CredentialFingerprint } from '~/core/contracts/schemas'
import { dec2 } from '~/core/money/num'
import { notOnDocument, sumByItem } from '~/core/transfer/quantities'
import { progressOf } from '~/core/receiving/over-receive'
import type { ProgressStatus } from '~/core/contracts/constants'

/**
 * A session that can still add to what is received: not yet inside the server's `receivedQty`
 * (SYNCED) and not thrown out for good (REJECTED).
 */
function isOpenSession(session: LocalSession): boolean {
  return session.status !== SESSION_STATUS.SYNCED && session.status !== SESSION_STATUS.REJECTED
}

export interface PurchaseRowInput {
  kind?: LocalPurchase['kind']
  locked?: boolean
  purchaseId: string
  number: string | null
  status: string | null
  vendorId: string
  vendorName: string
  locationId: string
  userId: string
  companyId: string
  purchDate: string | null
  totalAmount: string
}

export interface PurchaseItemRowInput {
  purchaseItemId: string
  purchaseId: string
  itemMasterId: string
  qty: string
  uomId: string
  receivedQty: string
}

export interface ItemRowInput {
  itemMasterId: string
  code: string | null
  barcode: string | null
  barcode2: string | null
  barcode3: string | null
  name: string
  uomStockId: string
  uomPurchaseId: string
}

export interface NewLineInput {
  purchaseItemId: string
  itemMasterId: string
  barcode: string | null
  qty: number
  uomPurchaseId: string
  uomId: string
  convQty: number
  convFound: boolean
  /**
   * True only for an addition that came from the PO item list instead of a scan. Optional, and
   * absent means "scanned": that is both the safe default and what every caller written before this
   * feature meant. `addScannedItem` therefore does not pass it at all.
   */
  pickedManually?: boolean
}

export interface PurchaseItemProgress {
  purchaseItemId: string
  orderedQty: number
  serverReceivedQty: number
  localPendingQty: number
  totalReceivedQty: number
  progress: ProgressStatus
}

export interface PurchaseProgress {
  orderedTotal: number
  serverReceivedTotal: number
  localPendingTotal: number
  totalReceivedTotal: number
  progress: ProgressStatus
  items: Map<string, PurchaseItemProgress>
}

export interface PurchaseDetail {
  purchase: LocalPurchase | undefined
  items: Array<
    LocalPurchaseItem & {
      item: LocalItem | undefined
      orderedQty: number
      serverReceivedQty: number
      localPendingQty: number
      totalReceivedQty: number
      progress: ProgressStatus
    }
  >
  progress: PurchaseProgress
}

/** Complete download of master/PO data, applied to the local tables in one transaction. */
export interface MasterDataSnapshot {
  purchases: PurchaseRowInput[]
  purchaseItems: PurchaseItemRowInput[]
  items: ItemRowInput[]
  units: Array<{ uomId: string; unit: string }>
  vendors: Array<{ vendorId: string; code: string | null; name: string; dueDate: string | null }>
  vendorItems: Array<{
    vendorItemId: string
    vendorId: string
    itemMasterId: string
    uomPurchase: string
    convQty: string
  }>
}

function nowIso(): string {
  return new Date().toISOString()
}

function emptyProgress(): PurchaseProgress {
  return {
    orderedTotal: 0,
    serverReceivedTotal: 0,
    localPendingTotal: 0,
    totalReceivedTotal: 0,
    progress: progressOf(0, 0),
    items: new Map(),
  }
}

/**
 * `meta` key holding the session screen's active tab. One source of truth: the screen writes it,
 * and both delete paths below remove it. A literal copy in either place would eventually drift.
 */
export function sessionTabKey(sessionId: string): string {
  return `sessionTab:${sessionId}`
}

/**
 * Local data repository (Dexie). One instance per database; `offlineDb`
 * is used by the app, while tests may create separate instances.
 */
export class LocalRepository {
  constructor(private readonly explicitDb?: StockOpsDb) {}

  get db(): StockOpsDb {
    return this.explicitDb ?? getOfflineDb()
  }

  /* ----------------------------- Meta ----------------------------- */

  async getMeta(key: string): Promise<string | null> {
    const row = await this.db.meta.get(key)
    return row?.value ?? null
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db.meta.put({ key, value })
  }

  /**
   * This device's own id, minted once and kept in `meta`. Credentials are cached per
   * (device, user), and the id also travels in the session marker so a document can be traced
   * back to the PDT that recorded it.
   */
  async ensureDeviceId(): Promise<string> {
    const existing = await this.getMeta('deviceId')
    if (existing) return existing
    const deviceId = newUuid()
    await this.setMeta('deviceId', deviceId)
    return deviceId
  }

  /* -------------------- Diagnostics trail (see diag-log.ts) -------------------- */

  /** The ONE way an entry enters the diagnostics trail; never throws at its callers. */
  async logEvent(entry: DiagEntryInput): Promise<void> {
    await writeLogEntry(this.db, entry)
  }

  /** Ring buffer: keeps the newest `max` entries (by primary key) and deletes the rest. */
  async pruneSyncLog(max?: number): Promise<number> {
    return pruneLog(this.db, max)
  }

  async countLogEntries(): Promise<number> {
    return countLogEntries(this.db)
  }

  /** How many entries are warn or error — the figure the diagnostics screen leads with. */
  async countProblemLogEntries(): Promise<number> {
    return countProblemLogEntries(this.db)
  }

  /** Newest entries first, at most `limit` of them. */
  async recentLogEntries(limit: number, onlyProblems = false): Promise<LocalSyncLogEntry[]> {
    return recentLogEntries(this.db, limit, onlyProblems)
  }

  /** Empties the trail and reports how many entries went. */
  async clearSyncLog(): Promise<number> {
    return clearLog(this.db)
  }

  /**
   * One count per session status, for the diagnostics snapshot. Six index counts rather than one
   * pass over the table: `status` is indexed, so each count is answered by the index alone and the
   * rows themselves are never read.
   */
  async sessionStatusCounts(): Promise<Record<SessionStatus, number>> {
    const counts = {} as Record<SessionStatus, number>
    for (const status of Object.values(SESSION_STATUS)) {
      counts[status] = await this.db.sessions.where('status').equals(status).count()
    }
    return counts
  }

  /* -------------------------- Data master ------------------------- */

  async upsertPurchases(rows: readonly PurchaseRowInput[]): Promise<number> {
    const at = nowIso()
    await this.db.purchases.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  async upsertPurchaseItems(rows: readonly PurchaseItemRowInput[]): Promise<number> {
    const at = nowIso()
    await this.db.purchaseItems.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  async upsertItems(rows: readonly ItemRowInput[]): Promise<number> {
    const at = nowIso()
    await this.db.items.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  async upsertUnits(rows: ReadonlyArray<{ uomId: string; unit: string }>): Promise<number> {
    const at = nowIso()
    await this.db.units.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  async upsertVendors(
    rows: ReadonlyArray<{
      vendorId: string
      code: string | null
      name: string
      dueDate: string | null
    }>,
  ): Promise<number> {
    const at = nowIso()
    await this.db.vendors.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  async upsertVendorItems(
    rows: ReadonlyArray<{
      vendorItemId: string
      vendorId: string
      itemMasterId: string
      uomPurchase: string
      convQty: string
    }>,
  ): Promise<number> {
    const at = nowIso()
    await this.db.vendorItems.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    return rows.length
  }

  /**
   * Clears master and PO tables only. Re-downloading data MUST NOT touch receiving sessions:
   * an unsent session is work the operator did with goods on the dock, and it exists nowhere
   * else yet.
   */
  async clearMasterData(): Promise<void> {
    await this.db.transaction(
      'rw',
      [
        this.db.purchases,
        this.db.purchaseItems,
        this.db.items,
        this.db.units,
        this.db.vendors,
        this.db.vendorItems,
      ],
      async () => {
        await Promise.all([
          this.db.purchases.clear(),
          this.db.purchaseItems.clear(),
          this.db.items.clear(),
          this.db.units.clear(),
          this.db.vendors.clear(),
          this.db.vendorItems.clear(),
        ])
      },
    )
  }

  /**
   * Swaps ALL master and PO tables for a fully downloaded snapshot, in one transaction.
   * Called only once every chunk has arrived, so a connection dropping mid-download leaves the
   * old data intact instead of a device that can no longer resolve a barcode. Receiving
   * sessions are never part of the swap.
   */
  async replaceMasterData(snapshot: MasterDataSnapshot): Promise<void> {
    const at = nowIso()
    await this.db.transaction(
      'rw',
      [
        this.db.purchases,
        this.db.purchaseItems,
        this.db.items,
        this.db.units,
        this.db.vendors,
        this.db.vendorItems,
      ],
      async () => {
        await this.db.purchases.clear()
        await this.db.purchaseItems.clear()
        await this.db.items.clear()
        await this.db.units.clear()
        await this.db.vendors.clear()
        await this.db.vendorItems.clear()
        await this.db.purchases.bulkPut(
          snapshot.purchases.map((row) => ({ ...row, updatedAt: at })),
        )
        await this.db.purchaseItems.bulkPut(
          snapshot.purchaseItems.map((row) => ({ ...row, updatedAt: at })),
        )
        await this.db.items.bulkPut(snapshot.items.map((row) => ({ ...row, updatedAt: at })))
        await this.db.units.bulkPut(snapshot.units.map((row) => ({ ...row, updatedAt: at })))
        await this.db.vendors.bulkPut(snapshot.vendors.map((row) => ({ ...row, updatedAt: at })))
        await this.db.vendorItems.bulkPut(
          snapshot.vendorItems.map((row) => ({ ...row, updatedAt: at })),
        )
      },
    )
  }

  /**
   * Swaps the PO list in one transaction, leaving the item master alone. Same reason as
   * `replaceMasterData`: download first, then replace, so a failed refresh costs nothing.
   */
  async replacePurchases(
    purchases: readonly PurchaseRowInput[],
    purchaseItems: readonly PurchaseItemRowInput[],
  ): Promise<void> {
    const at = nowIso()
    await this.db.transaction('rw', [this.db.purchases, this.db.purchaseItems], async () => {
      await this.db.purchases.clear()
      await this.db.purchaseItems.clear()
      await this.db.purchases.bulkPut(purchases.map((row) => ({ ...row, updatedAt: at })))
      await this.db.purchaseItems.bulkPut(purchaseItems.map((row) => ({ ...row, updatedAt: at })))
    })
  }

  /** Counts for the settings screen. Transfers share the PO tables and are not counted as POs. */
  async masterCounts(): Promise<Record<string, number>> {
    const transferIds = await this.db.purchases
      .filter((row) => row.kind === 'TRANSFER')
      .primaryKeys()
    const [purchases, purchaseItems, items, units, vendors, vendorItems] = await Promise.all([
      this.db.purchases.filter((row) => row.kind !== 'TRANSFER').count(),
      this.db.purchaseItems.where('purchaseId').noneOf(transferIds).count(),
      this.db.items.count(),
      this.db.units.count(),
      this.db.vendors.count(),
      this.db.vendorItems.count(),
    ])
    return { purchases, purchaseItems, items, units, vendors, vendorItems }
  }

  /* ---------------------------- Query ---------------------------- */

  async getPurchase(purchaseId: string): Promise<LocalPurchase | undefined> {
    return this.db.purchases.get(purchaseId)
  }

  /**
   * Several POs in ONE read, by id. A PO that is not on the device is simply absent from the map.
   * Used where the loop used to call `getPurchase` once per session (the outbox of up to 200).
   */
  async getPurchasesById(purchaseIds: readonly string[]): Promise<Map<string, LocalPurchase>> {
    const rows = await this.db.purchases.bulkGet([...new Set(purchaseIds)])
    const byId = new Map<string, LocalPurchase>()
    for (const row of rows) {
      if (row) byId.set(row.purchaseId, row)
    }
    return byId
  }

  async listPurchases(): Promise<LocalPurchase[]> {
    return this.db.purchases.orderBy('number').toArray()
  }

  /**
   * PO list + progress summary (computed in a single pass, not per PO), limited to POs in
   * locations this user may work in.
   * Progress = synced qty (server snapshot) + unsent local session qty.
   */
  async listPurchaseSummaries(userId: string | null): Promise<
    Array<
      LocalPurchase & {
        orderedTotal: number
        serverReceivedTotal: number
        localPendingTotal: number
        totalReceivedTotal: number
        progress: ProgressStatus
      }
    >
  > {
    const [purchases, purchaseItems, sessions] = await Promise.all([
      this.db.purchases.orderBy('number').toArray(),
      this.db.purchaseItems.toArray(),
      this.db.sessions.toArray(),
    ])
    const allowed = await this.getUserLocationIds(userId)
    const visible = purchases.filter(
      (purchase) =>
        allowed.has(purchase.locationId) &&
        (purchase.kind !== 'TRANSFER' || purchase.status === TRANSFER_STATUS_IN_TRANSIT),
    )

    const ordered = new Map<string, number>()
    const serverReceived = new Map<string, number>()
    for (const item of purchaseItems) {
      ordered.set(
        item.purchaseId,
        dec2((ordered.get(item.purchaseId) ?? 0) + Number(item.qty ?? 0)),
      )
      serverReceived.set(
        item.purchaseId,
        dec2((serverReceived.get(item.purchaseId) ?? 0) + Number(item.receivedQty ?? 0)),
      )
    }

    // Only the lines of sessions that can still change the picture are read. SYNCED sessions are
    // already inside `receivedQty` and REJECTED ones never count, yet they pile up as history until
    // the operator clears them: reading every line of every session made this screen slower every
    // week. One indexed read per open session (a handful) replaces one pass over the whole table.
    const openSessions = sessions.filter(isOpenSession)
    const localPending = new Map<string, number>()
    if (purchaseItems.length > 0) {
      const lineGroups = await Promise.all(
        openSessions.map((session) =>
          this.db.sessionItems.where('sessionId').equals(session.sessionId).toArray(),
        ),
      )
      openSessions.forEach((session, index) => {
        for (const line of lineGroups[index] ?? []) {
          localPending.set(
            session.purchaseId,
            dec2((localPending.get(session.purchaseId) ?? 0) + line.qty),
          )
        }
      })
    }

    return visible.map((purchase) => {
      const orderedTotal = ordered.get(purchase.purchaseId) ?? 0
      const serverReceivedTotal = serverReceived.get(purchase.purchaseId) ?? 0
      const localPendingTotal = localPending.get(purchase.purchaseId) ?? 0
      const totalReceivedTotal = dec2(serverReceivedTotal + localPendingTotal)
      return {
        ...purchase,
        orderedTotal,
        serverReceivedTotal,
        localPendingTotal,
        totalReceivedTotal,
        progress: progressOf(orderedTotal, totalReceivedTotal),
      }
    })
  }

  async searchPurchases(term: string): Promise<LocalPurchase[]> {
    const needle = term.trim().toLowerCase()
    const all = await this.db.purchases.toArray()
    if (!needle) return all.sort((a, b) => (a.number ?? '').localeCompare(b.number ?? ''))
    return all
      .filter(
        (purchase) =>
          (purchase.number ?? '').toLowerCase().includes(needle) ||
          purchase.vendorName.toLowerCase().includes(needle),
      )
      .sort((a, b) => (a.number ?? '').localeCompare(b.number ?? ''))
  }

  async getPurchaseItems(purchaseId: string): Promise<LocalPurchaseItem[]> {
    return this.db.purchaseItems.where('purchaseId').equals(purchaseId).toArray()
  }

  /**
   * Other POs on this device in the user's allowed locations that contain the given item, newest
   * first. Used when a scan resolves to a known item that is not on the PO being received: the
   * operator can be told where it DOES belong instead of only where it does not.
   *
   * `rows` holds at most `limit` POs, newest first; `total` counts ALL visible ones. They are
   * separate because the scan card names one PO and reports the rest as a count — deriving that
   * count from `rows.length` capped it at `limit - 1`, so an item on nine other POs was shown as
   * "+4".
   *
   * No status filter is needed — the local `purchases` table only ever holds POs that may be
   * received: the pull fetches CHECKED ones only, and refreshPurchases drops those that have
   * since closed. A purchase item whose PO is not in the table at all is dropped by the filter
   * below; since `replacePurchases` rewrites both tables in one transaction that cannot happen
   * today, so the filter is defensive — but it is also what keeps `total` counting only POs that
   * really exist and are allowed for this user.
   */
  async findPurchasesWithItem(
    itemMasterId: string,
    excludePurchaseId: string,
    userId: string | null,
    limit = 5,
  ): Promise<{
    rows: Array<{ purchaseId: string; number: string | null; vendorName: string }>
    total: number
  }> {
    const itemRows = await this.db.purchaseItems
      .where('itemMasterId')
      .equals(itemMasterId)
      .toArray()
    const ids = [...new Set(itemRows.map((row) => row.purchaseId))].filter(
      (id) => id !== excludePurchaseId,
    )
    if (ids.length === 0) return { rows: [], total: 0 }

    const [purchases, allowed] = await Promise.all([
      this.db.purchases.bulkGet(ids),
      this.getUserLocationIds(userId),
    ])
    const found = purchases
      // Purchase orders only: "this item belongs to another document" is never said about transfers.
      .filter((purchase): purchase is LocalPurchase =>
        Boolean(purchase && purchase.kind !== 'TRANSFER' && allowed.has(purchase.locationId)),
      )
      // `purchDate` is stored as 'YYYY-MM-DD HH:mm:ss', so plain string order is date order.
      .sort((a, b) => (b.purchDate ?? '').localeCompare(a.purchDate ?? ''))

    return {
      rows: found.slice(0, limit).map((purchase) => ({
        purchaseId: purchase.purchaseId,
        number: purchase.number,
        vendorName: purchase.vendorName,
      })),
      // Taken before the slice on purpose: `limit` caps what is listed, not what is reported.
      total: found.length,
    }
  }

  /**
   * Resolves what the scanner typed: all three barcode columns first, then the item code as a
   * fallback for a label that is too damaged to scan. Exact matches only — a partial code must
   * not resolve to a neighbouring item.
   */
  async getItemByBarcodeOrCode(scanned: string): Promise<LocalItem | undefined> {
    const needle = scanned.trim()
    if (!needle) return undefined
    const byBarcode =
      (await this.db.items.where('barcode').equals(needle).first()) ??
      (await this.db.items.where('barcode2').equals(needle).first()) ??
      (await this.db.items.where('barcode3').equals(needle).first())
    if (byBarcode) return byBarcode
    return this.db.items.where('code').equals(needle).first()
  }

  async getVendorItems(vendorId: string, itemMasterId: string): Promise<LocalVendorItem[]> {
    return this.db.vendorItems
      .where('[vendorId+itemMasterId]')
      .equals([vendorId, itemMasterId])
      .toArray()
  }

  async getItemMaster(itemMasterId: string): Promise<LocalItem | undefined> {
    return this.db.items.get(itemMasterId)
  }

  /**
   * Several item master rows in ONE read, by id. An id that is not on the device is simply absent
   * from the map. The scan cockpit needs the name of every item of a session, and it asks again each
   * time a new item is scanned, so a read per id (as `getItemMaster` is) adds up.
   */
  async getItemMasters(itemMasterIds: readonly string[]): Promise<Map<string, LocalItem>> {
    const rows = await this.db.items.bulkGet([...new Set(itemMasterIds)])
    const byId = new Map<string, LocalItem>()
    for (const row of rows) {
      if (row) byId.set(row.itemMasterId, row)
    }
    return byId
  }

  /* --------------------------- Sessions --------------------------- */

  async createSession(input: {
    purchaseId: string
    userId: string
    /**
     * Owner name, stored on the session. Optional because roughly forty-five calls in
     * `tests/integration/` pass only the three ids, and a required field would turn a product change
     * into a mass test edit. The one caller in the app (`features/purchase-orders/po-detail.tsx`) always
     * passes both.
     */
    userFullName?: string | null
    userLoginId?: string | null
    deviceId: string
    receiveDate?: string
  }): Promise<LocalSession> {
    const purchase = await this.getPurchase(input.purchaseId)
    const session: LocalSession = {
      ...(purchase?.kind ? { kind: purchase.kind } : {}),
      sessionId: newUuid(),
      purchaseId: input.purchaseId,
      purchaseNumber: purchase?.number ?? null,
      vendorName: purchase?.vendorName ?? null,
      userId: input.userId,
      // `?? null`, never left undefined: the row is read back by `ownerName`, and a stored null is
      // what the migration writes too, so both paths produce the same "Operator lain".
      userFullName: input.userFullName ?? null,
      userLoginId: input.userLoginId ?? null,
      deviceId: input.deviceId,
      status: SESSION_STATUS.RUNNING,
      invoiceNumber: '',
      doNumber: '',
      receiveDate: input.receiveDate ?? toLocalDateTime(new Date()),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      finalizedAt: null,
      syncedAt: null,
      receiveId: null,
      number: null,
      lastError: null,
      failureCode: null,
      overReceive: false,
      excessTotal: 0,
      sequence: await this.nextSequence(),
    }
    await this.db.sessions.put(session)
    return session
  }

  private async nextSequence(): Promise<number> {
    const last = await this.db.sessions.orderBy('sequence').last()
    return (last?.sequence ?? 0) + 1
  }

  async getSession(sessionId: string): Promise<LocalSession | undefined> {
    return this.db.sessions.get(sessionId)
  }

  async listSessions(): Promise<LocalSession[]> {
    return this.db.sessions.orderBy('sequence').reverse().toArray()
  }

  /**
   * Running sessions, newest first. The order matters and is therefore decided here, once: the PO
   * list shows `[0]` as "the session to continue" and the send-status screen lists them all, so
   * two callers would otherwise be free to disagree about which one is current. `sequence` is the
   * monotonic counter assigned by `createSession`.
   */
  async runningSessions(): Promise<LocalSession[]> {
    const running = await this.db.sessions.where('status').equals(SESSION_STATUS.RUNNING).toArray()
    return running.sort((a, b) => b.sequence - a.sequence)
  }

  /**
   * Transfers counted on this device and not yet delivered to the server: transfer id → session id.
   * A second session on one of them could only be refused.
   */
  async transfersInFlight(): Promise<Map<string, string>> {
    const sessions = await this.db.sessions
      .where('status')
      .anyOf(SESSION_STATUS.PENDING, SESSION_STATUS.SYNCING, SESSION_STATUS.FAILED)
      .toArray()
    return new Map(
      sessions
        .filter((session) => session.kind === 'TRANSFER')
        .map((session) => [session.purchaseId, session.sessionId]),
    )
  }

  /**
   * How many lines each session holds, keyed by sessionId. One pass over the table instead of one
   * query per session, because the send-status screen needs the count for every row at once.
   * Sessions with no lines are absent from the map, so read it with `?? 0`.
   */
  async countItemsBySession(): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    // `eachKey` over the sessionId index, not `each` over the table: the only field needed is the
    // key itself, and `each` deserializes every full record to read it. On a device holding a few
    // hundred unpurged documents that is tens of thousands of objects materialised on the main
    // thread, on the one screen whose job is to answer "did my work land" quickly.
    await this.db.sessionItems.orderBy('sessionId').eachKey((key) => {
      const sessionId = String(key)
      counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
    })
    return counts
  }

  /**
   * The lines of one session. Everything the operator scans lives in IndexedDB from the first
   * scan, so a session survives the app being killed, the device being rebooted or a shift
   * ending, and can be picked up again where it stopped.
   */
  async sessionItems(sessionId: string): Promise<LocalSessionItem[]> {
    return this.db.sessionItems.where('sessionId').equals(sessionId).toArray()
  }

  /**
   * The lines of many sessions in one read, by session id; within a session they come in the same
   * order as from sessionItems. A session without lines has no entry.
   */
  async sessionItemsBySession(
    sessionIds: readonly string[],
  ): Promise<Map<string, LocalSessionItem[]>> {
    const lines = await this.db.sessionItems
      .where('sessionId')
      .anyOf([...sessionIds])
      .toArray()
    const bySession = new Map<string, LocalSessionItem[]>()
    for (const line of lines) {
      const group = bySession.get(line.sessionId)
      if (group) group.push(line)
      else bySession.set(line.sessionId, [line])
    }
    return bySession
  }

  /**
   * The session's line for one PO item, or `undefined` when it has none yet. At most one can exist:
   * `[sessionId+purchaseItemId]` is what `addOrIncrementLine` merges on.
   *
   * It exists so a caller can learn the line's state as the DATABASE has it, immediately before
   * adding to it — which is the only honest source for "was this line already flagged as manual?".
   * A live-query snapshot can be a Dexie tick behind, and for that question being behind is not
   * harmless: it would make undo clear a flag that an earlier pick had legitimately raised.
   */
  async findSessionLine(
    sessionId: string,
    purchaseItemId: string,
  ): Promise<LocalSessionItem | undefined> {
    return this.db.sessionItems
      .where('[sessionId+purchaseItemId]')
      .equals([sessionId, purchaseItemId])
      .first()
  }

  async addOrIncrementLine(sessionId: string, input: NewLineInput): Promise<LocalSessionItem> {
    // One transaction: two concurrent adds for the same PO item must merge into one line.
    return this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const existing = await this.db.sessionItems
        .where('[sessionId+purchaseItemId]')
        .equals([sessionId, input.purchaseItemId])
        .first()

      if (existing) {
        // The manual flag only ever goes UP here. A line that once received qty without a barcode
        // keeps saying so even when later scans add to it, because that is what the flag claims:
        // "part of this qty was never scanned". The only place it comes back down is undo of the
        // addition that raised it (`handleUndo` in features/receiving/cockpit/cockpit-actions.ts),
        // through `setLinePickedManually` below.
        const updated: LocalSessionItem = {
          ...existing,
          qty: dec2(existing.qty + input.qty),
          pickedManually: existing.pickedManually || Boolean(input.pickedManually),
        }
        await this.db.sessionItems.put(updated)
        await this.touchSession(sessionId)
        return updated
      }

      const line: LocalSessionItem = {
        lineId: newUuid(),
        sessionId,
        purchaseItemId: input.purchaseItemId,
        itemMasterId: input.itemMasterId,
        barcode: input.barcode,
        qty: dec2(input.qty),
        uomPurchaseId: input.uomPurchaseId,
        uomId: input.uomId,
        convQty: input.convQty,
        convFound: input.convFound,
        pickedManually: Boolean(input.pickedManually),
        createdAt: nowIso(),
      }
      await this.db.sessionItems.put(line)
      await this.touchSession(sessionId)
      return line
    })
  }

  async setLineQty(lineId: string, qty: number): Promise<void> {
    await this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const line = await this.db.sessionItems.get(lineId)
      if (!line) return
      if (qty <= 0) {
        await this.db.sessionItems.delete(lineId)
      } else {
        await this.db.sessionItems.put({ ...line, qty: dec2(qty) })
      }
      await this.touchSession(line.sessionId)
    })
  }

  /**
   * Sets the manual flag on one line. The ONLY caller is undo in the scan cockpit, and the only
   * value it ever passes is `false`: a pick that is taken back must not leave a line claiming that
   * part of its qty was never scanned when, after the undo, all of it was. A badge that lies is
   * worse than no badge, because the whole point of the flag is the audit trail.
   *
   * A separate write rather than a parameter on `setLineQty`: the two are independent, every other
   * caller of `setLineQty` would have to learn about a flag it has no opinion on, and the worst case
   * when this second write fails is a line that stays flagged — the conservative direction.
   */
  async setLinePickedManually(lineId: string, pickedManually: boolean): Promise<void> {
    await this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const line = await this.db.sessionItems.get(lineId)
      if (!line) return
      await this.db.sessionItems.put({ ...line, pickedManually })
      await this.touchSession(line.sessionId)
    })
  }

  /** Sets the expiry date of one line, or clears it with `null` ("no expiry date"). */
  async setLineExpiredDate(lineId: string, expiredDate: string | null): Promise<void> {
    await this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const line = await this.db.sessionItems.get(lineId)
      if (!line) return
      await this.db.sessionItems.put({ ...line, expiredDate })
      await this.touchSession(line.sessionId)
    })
  }

  /**
   * Gives `expiredDate` to every line of the session that has none yet (`undefined`, `null` or an
   * empty string) and leaves lines that already have a date alone. Returns how many lines changed.
   */
  async applyExpiredDateToEmptyLines(sessionId: string, expiredDate: string): Promise<number> {
    return this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const lines = await this.db.sessionItems.where('sessionId').equals(sessionId).toArray()
      const empty = lines.filter((line) => !line.expiredDate)
      if (empty.length === 0) return 0
      await this.db.sessionItems.bulkPut(empty.map((line) => ({ ...line, expiredDate })))
      await this.touchSession(sessionId)
      return empty.length
    })
  }

  async removeLine(lineId: string): Promise<void> {
    await this.db.transaction('rw', [this.db.sessionItems, this.db.sessions], async () => {
      const line = await this.db.sessionItems.get(lineId)
      if (!line) return
      await this.db.sessionItems.delete(lineId)
      await this.touchSession(line.sessionId)
    })
  }

  private async touchSession(sessionId: string): Promise<void> {
    const session = await this.db.sessions.get(sessionId)
    if (!session) return
    await this.db.sessions.put({ ...session, updatedAt: nowIso() })
  }

  async updateSessionDraft(
    sessionId: string,
    patch: Partial<
      Pick<LocalSession, 'invoiceNumber' | 'doNumber' | 'receiveDate' | 'transferNote'>
    >,
  ): Promise<void> {
    const session = await this.db.sessions.get(sessionId)
    if (!session) return
    await this.db.sessions.put({ ...session, ...patch, updatedAt: nowIso() })
  }

  /**
   * Closes a session for editing and puts it in the outbox, where it waits to be pushed. This
   * is the point of no return for the operator: the invoice and DO numbers are required here
   * because the server will not accept the document without them.
   */
  async finalizeSession(
    sessionId: string,
    input: {
      invoiceNumber: string
      doNumber: string
      receiveDate: string
      transferNote?: string
      /** Transfer only: the operator confirmed that nothing arrived. */
      nothingReceived?: boolean
    },
  ): Promise<LocalSession | undefined> {
    const tables = [this.db.sessions, this.db.sessionItems, this.db.purchaseItems]
    return this.db.transaction('rw', tables, async () => {
      const session = await this.db.sessions.get(sessionId)
      if (!session) return undefined
      let transfer: Pick<LocalSession, 'expected' | 'transferNote' | 'nothingReceived'> = {}
      if (session.kind === 'TRANSFER') {
        const sent = await this.db.purchaseItems
          .where('purchaseId')
          .equals(session.purchaseId)
          .toArray()
        // Gone from the device: received elsewhere or cancelled. Keep the session RUNNING.
        if (sent.length === 0) {
          throw new Error('Dokumen transfer ini sudah tidak ada di perangkat. Unduh ulang data.')
        }
        // The server would refuse this every time, and the difference screen cannot list it.
        const counted = await this.db.sessionItems.where('sessionId').equals(sessionId).toArray()
        if (notOnDocument(sumByItem(sent), sumByItem(counted)).length > 0) {
          throw new Error(
            'Ada barang yang sudah tidak ada di dokumen. Hapus barisnya di tab Item, lalu kirim lagi.',
          )
        }
        const note = input.transferNote?.trim() ?? ''
        // Without a line the whole document goes back as a return, so it has to be said out loud.
        if (counted.length === 0 && !(input.nothingReceived && note)) {
          throw new Error(
            'Belum ada item yang discan. Centang "Tidak ada barang diterima" dan isi alasannya.',
          )
        }
        transfer = {
          expected: sent.map((row) => ({ itemMasterId: row.itemMasterId, qty: Number(row.qty) })),
          transferNote: note,
          nothingReceived: counted.length === 0,
        }
      }
      const updated: LocalSession = {
        ...session,
        ...transfer,
        invoiceNumber: input.invoiceNumber.trim(),
        doNumber: input.doNumber.trim(),
        receiveDate: input.receiveDate,
        status: SESSION_STATUS.PENDING,
        finalizedAt: nowIso(),
        lastError: null,
        failureCode: null,
        updatedAt: nowIso(),
      }
      await this.db.sessions.put(updated)

      // "Nobody decided" (undefined) becomes "no expiry date" (null) at the moment the session
      // closes. If it stayed undefined, `buildSessionPayload` would omit the field, and the server
      // would read the line as coming from an older app and write the receive day as its expiry.
      const lines = await this.db.sessionItems.where('sessionId').equals(sessionId).toArray()
      await this.db.sessionItems.bulkPut(
        lines
          .filter((line) => line.expiredDate === undefined)
          .map((line) => ({ ...line, expiredDate: null })),
      )
      return updated
    })
  }

  /**
   * The outbox: sessions waiting to be pushed, oldest first by `sequence`, except sessions the
   * server refused until an admin acts (`BACKOFF_CODES`), which always go last.
   *
   * When `respectAccessBackoff` is true (automatic syncs), such sessions refused within
   * `ACCESS_RETRY_BACKOFF_MS` are skipped so they wait out their pause; manual syncs omit the
   * option and try everything.
   *
   * SYNCING is deliberately absent. Sync runs never overlap, so anything still marked SYNCING
   * is a leftover from a crashed run; `resetStaleSyncingSessions` returns those to PENDING at
   * the start of every run, which is what puts them back in this list.
   */
  async outboxSessions(
    options: { respectAccessBackoff?: boolean; now?: number } = {},
  ): Promise<LocalSession[]> {
    const pending = await this.db.sessions.where('status').equals(SESSION_STATUS.PENDING).toArray()
    const failed = await this.db.sessions.where('status').equals(SESSION_STATUS.FAILED).toArray()
    const now = options.now ?? Date.now()
    const waiting = (session: LocalSession): boolean => {
      if (!BACKOFF_CODES.includes(session.failureCode ?? '') || !session.accessDeniedAt)
        return false
      return now - Date.parse(session.accessDeniedAt) < ACCESS_RETRY_BACKOFF_MS
    }
    const refused = (session: LocalSession): number =>
      BACKOFF_CODES.includes(session.failureCode ?? '') ? 1 : 0
    return (
      [...pending, ...failed]
        .filter((session) => !(options.respectAccessBackoff && waiting(session)))
        // Sessions the server refused for location access go last, whatever their age: a batch holds
        // at most MAX_PUSH_SESSIONS, and a pile of refused sessions at the front would starve the
        // sessions that can actually be accepted.
        .sort((a, b) => refused(a) - refused(b) || a.sequence - b.sequence)
    )
  }

  async setSessionStatus(sessionId: string, status: SessionStatus): Promise<void> {
    const session = await this.db.sessions.get(sessionId)
    if (!session) return
    await this.db.sessions.put({ ...session, status, updatedAt: nowIso() })
  }

  async markSyncing(sessionId: string): Promise<void> {
    await this.setSessionStatus(sessionId, SESSION_STATUS.SYNCING)
  }

  /**
   * `markSyncing` for a whole batch in ONE transaction: one read and one write instead of a
   * transaction per session. Ids that no longer exist are skipped, like `setSessionStatus` does.
   */
  async markSyncingMany(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return
    const updatedAt = nowIso()
    await this.db.transaction('rw', this.db.sessions, async () => {
      const rows = await this.db.sessions.bulkGet([...sessionIds])
      await this.db.sessions.bulkPut(
        rows.flatMap((row) => (row ? [{ ...row, status: SESSION_STATUS.SYNCING, updatedAt }] : [])),
      )
    })
  }

  /** Reset sessions stuck in SYNCING state (e.g. app closed mid-sync). */
  async resetStaleSyncingSessions(): Promise<number> {
    // One transaction: the sessions are read and rewritten atomically, so a session that
    // markSynced finishes in between can never be flipped back to FAILED by a stale snapshot.
    return this.db.transaction('rw', this.db.sessions, async () => {
      const syncing = await this.db.sessions
        .where('status')
        .equals(SESSION_STATUS.SYNCING)
        .toArray()
      if (syncing.length === 0) return 0
      await this.db.sessions.bulkPut(
        syncing.map((session) => ({
          ...session,
          status: SESSION_STATUS.FAILED,
          lastError: 'Sinkronisasi terputus. Coba lagi.',
          failureCode: null,
          updatedAt: nowIso(),
        })),
      )
      return syncing.length
    })
  }

  /**
   * Records the server's answer: the official id and document number, after which the session
   * is read-only on the device — it exists centrally now and local edits would be a lie.
   *
   * Idempotent and atomic. A session that is already SYNCED is left untouched, because the
   * same answer arriving twice (a replay, a retried push) would otherwise count its qty into
   * the local received totals a second time.
   *
   * It writes THREE tables: the session row, every line of that session (`serverExcess`), and the
   * PO items (`receivedQty`). The last of those is the one skipped on a replay; the per-line
   * figures are not — see the two comments inside.
   */
  async markSynced(
    sessionId: string,
    result: {
      receiveId: string
      number: string
      overReceive: boolean
      excessTotal: number
      /**
       * The server's per-line verdict, straight from `syncSessionResultSchema.lines`. Optional so
       * that every existing caller — and every existing test — keeps working without it; a caller
       * that omits it simply stores no per-item detail, which reads as "not known on this device".
       */
      lines?: ReadonlyArray<{ purchaseItemId: string; excess: number }>
      /** true when the server answered IDEMPOTENT_REPLAY (the document already existed). */
      replay?: boolean
    },
  ): Promise<void> {
    await this.db.transaction(
      'rw',
      [this.db.sessions, this.db.sessionItems, this.db.purchaseItems, this.db.purchases],
      async () => {
        const session = await this.db.sessions.get(sessionId)
        if (!session || session.status === SESSION_STATUS.SYNCED) return
        // A received transfer is finished: it leaves the list without waiting for a download.
        if (session.kind === 'TRANSFER') {
          await this.db.purchases.update(session.purchaseId, { status: TRANSFER_STATUS_APPROVED })
        }

        await this.db.sessions.put({
          ...session,
          status: SESSION_STATUS.SYNCED,
          receiveId: result.receiveId,
          number: result.number,
          overReceive: result.overReceive,
          excessTotal: result.excessTotal,
          syncedAt: nowIso(),
          lastError: null,
          failureCode: null,
          updatedAt: nowIso(),
        })

        const lines = await this.db.sessionItems.where('sessionId').equals(sessionId).toArray()

        // The server's per-line over-receive, stored so the screens stop recomputing it. From here
        // on `purchaseItems.receivedQty` contains this session (see the next block), which makes
        // the local formula count the session twice — a delivery that exactly fills the order
        // would report the whole delivery as excess.
        //
        // Matched by `purchaseItemId`, never by `clientLineId`: on a replay the server builds
        // `clientLineId` POSITIONALLY from the payload it was handed, so a different order would
        // pair the numbers with the wrong rows and nothing would complain. `purchaseItemId` comes
        // from the stored row itself on both paths, and `addOrIncrementLine`'s unique
        // `[sessionId+purchaseItemId]` index makes it unique within a session locally.
        //
        // Written on a replay TOO, unlike the receivedQty increment below. A replayed answer is
        // derived from the memo the server wrote when the document first landed, so its figures
        // are real — and a replayed document has no other way of ever getting them.
        if (result.lines) {
          const serverExcess = new Map<string, number>()
          for (const line of result.lines) serverExcess.set(line.purchaseItemId, line.excess)
          await this.db.sessionItems.bulkPut(
            lines.flatMap((line) => {
              const excess = serverExcess.get(line.purchaseItemId)
              return excess === undefined ? [] : [{ ...line, serverExcess: excess }]
            }),
          )
        }

        // Fix for "Received" regression bug: once SYNCED, the session qty leaves
        // localPending, but the server snapshot (receivedQty) is not refreshed yet.
        // Add the qty locally so the "Received" number does not drop; the next pull
        // overwrites it. Skipped on replay: the document came from an earlier request
        // whose qty may already be in the snapshot, so sync() refreshes the PO list instead.
        if (result.replay) return
        // Summed per PO line first, so a PO line that appears twice still gets both quantities.
        const addedByPurchaseItem = new Map<string, number>()
        for (const line of lines) {
          const added = addedByPurchaseItem.get(line.purchaseItemId) ?? 0
          addedByPurchaseItem.set(line.purchaseItemId, dec2(added + line.qty))
        }
        const purchaseItems = await this.db.purchaseItems.bulkGet([...addedByPurchaseItem.keys()])
        await this.db.purchaseItems.bulkPut(
          purchaseItems.flatMap((purchaseItem) => {
            if (!purchaseItem) return []
            const current = Number(purchaseItem.receivedQty ?? 0)
            const added = addedByPurchaseItem.get(purchaseItem.purchaseItemId) ?? 0
            return [{ ...purchaseItem, receivedQty: String(dec2(current + added)) }]
          }),
        )
      },
    )
  }

  /**
   * A TEMPORARY failure: the session stays in the queue with its lines intact and is retried
   * on the next sync. Nothing is ever deleted here — being offline, or a server having a bad
   * minute, must not cost the operator a delivery they already counted.
   */
  async markFailed(sessionId: string, error: string, code?: string | null): Promise<void> {
    await this.db.transaction('rw', this.db.sessions, async () => {
      const session = await this.db.sessions.get(sessionId)
      // A session the server already stored must never go back to the queue (it would only replay).
      if (!session || session.status === SESSION_STATUS.SYNCED) return
      await this.db.sessions.put({
        ...session,
        status: SESSION_STATUS.FAILED,
        lastError: error,
        failureCode: code ?? null,
        accessDeniedAt: BACKOFF_CODES.includes(code ?? '') ? nowIso() : undefined,
        updatedAt: nowIso(),
      })
    })
  }

  /**
   * The server saw that the document changed after the operator counted it. The session goes back to
   * RUNNING with every scanned line, so the operator can check them against the new document.
   */
  async reopenSession(sessionId: string, message: string, code: string): Promise<void> {
    await this.db.transaction('rw', this.db.sessions, async () => {
      const session = await this.db.sessions.get(sessionId)
      if (!session || session.status === SESSION_STATUS.SYNCED) return
      await this.db.sessions.put({
        ...session,
        status: SESSION_STATUS.RUNNING,
        finalizedAt: null,
        expected: undefined,
        nothingReceived: undefined,
        lastError: message,
        failureCode: code,
        updatedAt: nowIso(),
      })
    })
  }

  /** PERMANENT rejection (PO closed/deleted/validation): terminal, exits queue. */
  async markRejected(sessionId: string, error: string, code: string): Promise<void> {
    await this.db.transaction('rw', this.db.sessions, async () => {
      const session = await this.db.sessions.get(sessionId)
      if (!session || session.status === SESSION_STATUS.SYNCED) return
      await this.db.sessions.put({
        ...session,
        status: SESSION_STATUS.REJECTED,
        lastError: error,
        failureCode: code,
        updatedAt: nowIso(),
      })
    })
  }

  /**
   * Frees storage by deleting sessions that are already in the central system. Only SYNCED
   * ones: anything still in the queue exists on this device and nowhere else. The screen asks
   * the operator to confirm first, since nothing here can be undone.
   */
  async deleteSyncedSessions(): Promise<number> {
    const synced = await this.db.sessions.where('status').equals(SESSION_STATUS.SYNCED).toArray()
    const ids = synced.map((session) => session.sessionId)
    await this.db.transaction(
      'rw',
      [this.db.sessions, this.db.sessionItems, this.db.meta],
      async () => {
        await this.db.sessionItems.where('sessionId').anyOf(ids).delete()
        await this.db.sessions.bulkDelete(ids)
        // This is the path most sessions actually take (synced, then cleared from Settings), so
        // without it the tab keys leak for the overwhelming majority of sessions.
        await this.db.meta.bulkDelete(ids.map((id) => sessionTabKey(id)))
      },
    )
    return ids.length
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.db.transaction(
      'rw',
      [this.db.sessions, this.db.sessionItems, this.db.meta],
      async () => {
        await this.db.sessionItems.where('sessionId').equals(sessionId).delete()
        await this.db.sessions.delete(sessionId)
        // UI state parked on this session; without this the `meta` table grows by one permanent
        // row per session ever opened.
        await this.db.meta.delete(sessionTabKey(sessionId))
      },
    )
  }

  /* --------- Progress: how much of a PO has been received so far --------- */

  async getPurchaseProgress(
    purchaseId: string,
    // The PO lines, when the caller has just read them: they are then not read a second time.
    preloadedItems?: LocalPurchaseItem[],
  ): Promise<PurchaseProgress> {
    const items = preloadedItems ?? (await this.getPurchaseItems(purchaseId))
    const sessions = await this.db.sessions.where('purchaseId').equals(purchaseId).toArray()
    const pendingSessions = sessions.filter(isOpenSession)
    const sessionIds = pendingSessions.map((session) => session.sessionId)

    // `equals` per session, not `anyOf`: measured about twice as fast for the one or two sessions a
    // PO normally has, and this runs again on every scan.
    const lines = (
      await Promise.all(
        sessionIds.map((sessionId) =>
          this.db.sessionItems.where('sessionId').equals(sessionId).toArray(),
        ),
      )
    ).flat()

    const localPending = new Map<string, number>()
    for (const line of lines) {
      localPending.set(
        line.purchaseItemId,
        dec2((localPending.get(line.purchaseItemId) ?? 0) + line.qty),
      )
    }

    const map = new Map<string, PurchaseItemProgress>()
    let orderedTotal = 0
    let serverTotal = 0
    let pendingTotal = 0
    for (const item of items) {
      const orderedQty = Number(item.qty ?? 0)
      const serverReceivedQty = Number(item.receivedQty ?? 0)
      const localPendingQty = localPending.get(item.purchaseItemId) ?? 0
      const totalReceivedQty = dec2(serverReceivedQty + localPendingQty)
      orderedTotal = dec2(orderedTotal + orderedQty)
      serverTotal = dec2(serverTotal + serverReceivedQty)
      pendingTotal = dec2(pendingTotal + localPendingQty)
      map.set(item.purchaseItemId, {
        purchaseItemId: item.purchaseItemId,
        orderedQty,
        serverReceivedQty,
        localPendingQty,
        totalReceivedQty,
        progress: progressOf(orderedQty, totalReceivedQty),
      })
    }

    return {
      orderedTotal,
      serverReceivedTotal: serverTotal,
      localPendingTotal: pendingTotal,
      totalReceivedTotal: dec2(serverTotal + pendingTotal),
      progress: progressOf(orderedTotal, dec2(serverTotal + pendingTotal)),
      items: map,
    }
  }

  async getPurchaseDetail(purchaseId: string, userId: string | null): Promise<PurchaseDetail> {
    const purchase = await this.getPurchase(purchaseId)
    if (purchase && !(await this.getUserLocationIds(userId)).has(purchase.locationId)) {
      // Same answer as a PO that is not on the device: the screen already knows how to show it.
      return { purchase: undefined, items: [], progress: emptyProgress() }
    }
    const rawItems = await this.getPurchaseItems(purchaseId)
    const progress = await this.getPurchaseProgress(purchaseId, rawItems)
    // One read for the master data of every line, instead of one read per line. A live query
    // runs this again at every change of a table it touched, so a read per line is paid each time.
    const masters = await this.db.items.bulkGet([
      ...new Set(rawItems.map((item) => item.itemMasterId)),
    ])
    const masterById = new Map<string, LocalItem>()
    for (const master of masters) {
      if (master) masterById.set(master.itemMasterId, master)
    }
    const items = rawItems.map((item) => {
      const itemProgress = progress.items.get(item.purchaseItemId)
      return {
        ...item,
        item: masterById.get(item.itemMasterId),
        orderedQty: itemProgress?.orderedQty ?? Number(item.qty ?? 0),
        serverReceivedQty: itemProgress?.serverReceivedQty ?? 0,
        localPendingQty: itemProgress?.localPendingQty ?? 0,
        totalReceivedQty: itemProgress?.totalReceivedQty ?? 0,
        progress: itemProgress?.progress ?? progressOf(0, 0),
      }
    })
    return { purchase, items, progress }
  }

  /* ------------------------ Location access ------------------------ */

  /**
   * Replaces the locations of ONE user by exactly this list. Delete and write happen in one
   * transaction, so a reader never sees a half-replaced list. It also records that the device
   * has learned this user's locations, even when the list is empty: that is what tells "the
   * server gave this user nothing" apart from "this device has not asked yet".
   */
  async setUserLocations(userId: string, locationIds: readonly string[]): Promise<void> {
    const ids = normalizeLocationIds(locationIds)
    await this.db.transaction('rw', [this.db.userLocations, this.db.meta], async () => {
      await this.db.userLocations.where('userId').equals(userId).delete()
      await this.db.userLocations.bulkPut(ids.map((locationId) => ({ userId, locationId })))
      await this.db.meta.put({
        key: `${USER_LOCATIONS_KNOWN_META_PREFIX}${userId}`,
        value: nowIso(),
      })
    })
  }

  /** True once the server has told this device which locations the user may work in. */
  async hasLearnedUserLocations(userId: string | null): Promise<boolean> {
    if (!userId) return false
    return (await this.getMeta(`${USER_LOCATIONS_KNOWN_META_PREFIX}${userId}`)) !== null
  }

  /** The locations a user may work in. No user, or a user with no rows, means no access. */
  async getUserLocationIds(userId: string | null): Promise<Set<string>> {
    if (!userId) return new Set()
    const rows = await this.db.userLocations.where('userId').equals(userId).toArray()
    return new Set(rows.map((row) => row.locationId))
  }

  /** Union of the locations of every user cached on this device, sorted. */
  async listAllUserLocationIds(): Promise<string[]> {
    const rows = await this.db.userLocations.toArray()
    return normalizeLocationIds(rows.map((row) => row.locationId))
  }

  async replaceLocations(rows: ReadonlyArray<{ locationId: string; name: string }>): Promise<void> {
    const at = nowIso()
    await this.db.transaction('rw', this.db.locations, async () => {
      await this.db.locations.clear()
      await this.db.locations.bulkPut(rows.map((row) => ({ ...row, updatedAt: at })))
    })
  }

  async listLocations(): Promise<LocalLocation[]> {
    return this.db.locations.toArray()
  }

  /**
   * Remembers which locations the PO list on this device now covers. Called right after a PO
   * download is swapped in, so that the next sync can tell whether the users' locations have
   * changed since.
   */
  async recordPullCoverage(): Promise<void> {
    await this.setMeta(
      PURCHASE_COVERAGE_META_KEY,
      JSON.stringify(await this.listAllUserLocationIds()),
    )
  }

  /**
   * True when the locations of the cached users equal what the last PO download covered. Missing
   * or unreadable coverage counts as NOT current: a device that never recorded it (a first run,
   * or an app update) is refreshed once, which is what hides POs it should not hold any more.
   */
  async isPullCoverageCurrent(): Promise<boolean> {
    const raw = await this.getMeta(PURCHASE_COVERAGE_META_KEY)
    if (raw === null) return false
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return false
      return sameLocationIds(parsed.map(String), await this.listAllUserLocationIds())
    } catch {
      return false
    }
  }

  /**
   * Everything that must be true right after a PO list was swapped in: nothing is waiting to be
   * retried, the list is known to cover the locations of the users cached now, and the moment of the
   * swap is on record (a login uses it to skip a second download). The three belong together; the
   * two places that swap the list call this instead of repeating the steps, so a third one cannot
   * forget one of them.
   */
  async markPurchasesPulled(): Promise<void> {
    await this.setMeta(PURCHASES_STALE_META_KEY, '0')
    await this.recordPullCoverage()
    await this.setMeta(PURCHASES_PULLED_AT_META_KEY, nowIso())
  }

  /**
   * Whether this user may keep working on the PO they started a session for. Two cases are NOT
   * treated as forbidden, because locking an operator out of work already in their hands on a
   * guess would be worse than letting the server decide at sync time:
   * - the PO is not on the device (it has left the list since the session began);
   * - the device has never learned this user's locations (right after an app update, while
   *   offline), so an empty list means "unknown", not "taken away".
   * Once the locations ARE known, a PO outside them is forbidden. This is only the guard for
   * continuing a session; the lists themselves stay fail-closed.
   */
  async canAccessPurchase(userId: string | null, purchaseId: string): Promise<boolean> {
    const purchase = await this.getPurchase(purchaseId)
    if (!purchase) return true
    if (!(await this.hasLearnedUserLocations(userId))) return true
    return (await this.getUserLocationIds(userId)).has(purchase.locationId)
  }

  /**
   * True when the PO list was swapped within `maxAgeMs`, nothing is waiting to be retried, and it
   * covers the locations of the users cached now. A login uses it to skip a second download of a
   * list that the automatic sync it triggered has just fetched.
   */
  async isPurchaseListFresh(maxAgeMs: number, now: number = Date.now()): Promise<boolean> {
    const pulledAt = await this.getMeta(PURCHASES_PULLED_AT_META_KEY)
    if (pulledAt === null) return false
    const age = now - Date.parse(pulledAt)
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return false
    if ((await this.getMeta(PURCHASES_STALE_META_KEY)) === '1') return false
    return this.isPullCoverageCurrent()
  }

  /**
   * The sessions this user may see, newest first: all of their own, plus a colleague's only when
   * the PO sits in one of this user's locations. A colleague's session whose PO is not on the
   * device stays hidden, because its location is unknown (fail-closed).
   */
  async listSessionsVisibleTo(userId: string | null): Promise<LocalSession[]> {
    const [sessions, allowed] = await Promise.all([
      this.listSessions(),
      this.getUserLocationIds(userId),
    ])
    const foreignPurchaseIds = [
      ...new Set(
        sessions
          .filter((session) => session.userId !== userId)
          .map((session) => session.purchaseId),
      ),
    ]
    const purchases = await this.db.purchases.bulkGet(foreignPurchaseIds)
    const visiblePurchaseIds = new Set<string>()
    for (const purchase of purchases) {
      if (purchase && allowed.has(purchase.locationId)) visiblePurchaseIds.add(purchase.purchaseId)
    }
    return sessions.filter(
      (session) => session.userId === userId || visiblePurchaseIds.has(session.purchaseId),
    )
  }

  /* -------------------------- Credentials -------------------------- */

  async saveCredential(credential: LocalCredential): Promise<void> {
    await this.db.credentials.put(credential)
  }

  async listCredentials(): Promise<LocalCredential[]> {
    return this.db.credentials.toArray()
  }

  /**
   * What the server authenticates a device by, for every user cached on it. Only these three
   * fields are ever sent: the rest of a credential (the password hash) stays on the device.
   */
  async listCredentialFingerprints(): Promise<CredentialFingerprint[]> {
    const cached = await this.listCredentials()
    return cached.map(({ userId, loginId, fingerprint }) => ({ userId, loginId, fingerprint }))
  }

  async getCredential(deviceId: string, loginId: string): Promise<LocalCredential | undefined> {
    const all = await this.db.credentials.where('deviceId').equals(deviceId).toArray()
    return all.find((credential) => credential.loginId === loginId)
  }

  /**
   * Drops the cached credentials of users the server has revoked. Takes a list, because
   * revocation covers every user cached on this shared PDT and not just whoever is signed in.
   */
  async removeCredentialsForUsers(userIds: readonly string[]): Promise<number> {
    if (userIds.length === 0) return 0
    return this.db.transaction(
      'rw',
      [this.db.credentials, this.db.userLocations, this.db.meta],
      async () => {
        const keys = await this.db.credentials
          .where('userId')
          .anyOf([...userIds])
          .primaryKeys()
        await this.db.credentials.bulkDelete(keys)
        // A revoked user's locations must not keep widening the PO list the device downloads.
        await this.db.userLocations
          .where('userId')
          .anyOf([...userIds])
          .delete()
        await this.db.meta.bulkDelete(
          userIds.map((userId) => `${USER_LOCATIONS_KNOWN_META_PREFIX}${userId}`),
        )
        return keys.length
      },
    )
  }
}

export const localRepo = new LocalRepository()

export type {
  LocalCredential,
  LocalItem,
  LocalPurchase,
  LocalPurchaseItem,
  LocalSession,
  LocalSessionItem,
  LocalUnit,
  LocalVendor,
  LocalVendorItem,
}
