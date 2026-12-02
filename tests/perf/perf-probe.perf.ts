// The measuring of `npm run perf:probe` (scripts/perf-probe.mjs). It does not test anything: it
// fills the development database with made-up history, runs the work that a big history makes
// slow, and prints how long each part took. The made-up rows are marked, and
// `npm run perf:probe -- --clean` removes exactly those and the documents of the probe's own pushes.
import 'dotenv/config'
import { afterAll, describe, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb, getPool } from '~/server/db/client'
import { invalidateCache } from '~/server/db/cache'
import { rowsOf } from '~/server/db/rows'
import { computeFingerprint } from '~/server/crypto/credentials'
import { minIdForApp } from '~/core/identity/ids'
import { getReceivedAggregate } from '~/server/services/pull-service'
import { getLocationIdsByUser } from '~/server/services/location-access'
import { syncPush } from '~/server/services/sync-service'
import type { PushInput, ReceiveSessionInput } from '~/core/contracts/schemas'
// @ts-expect-error - ESM script without TypeScript declarations
import * as guard from '../../scripts/lib/perf-guard.mjs'

/** Sessions that the probe pushes start with this, so that --clean can find their documents. */
const SESSION_PREFIX = 'perf-probe-'
/** The prefix number of every made-up document, and the memo of every made-up line. */
const FILL_MARK = 'PERF'

const DOCS = Number(process.env.PERF_DOCS ?? 200_000)
const ITEMS = Number(process.env.PERF_ITEMS ?? 600_000)
const CLEAN_ONLY = process.env.PERF_CLEAN === '1'
const LOGIN_ID = process.env.PERF_LOGIN_ID ?? 'pdt'
const PASSWORD = process.env.PERF_PASSWORD ?? 'pdt123'

const say = (text: string) => process.stdout.write(`[perf] ${text}\n`)

async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now()
  const result = await work()
  say(`${label}: ${Date.now() - started} ms`)
  return result
}

type Template = {
  purchaseId: string
  vendorId: string
  locationId: string
  userId: string
  fingerprint: string
  lines: Array<{ purchaseItemId: string; itemMasterId: string; uomId: string }>
}

/** The demo PO and user that the probe pushes against (npm run db:seed makes them). */
async function discover(): Promise<Template> {
  const db = getDb()
  const [user] = rowsOf<Record<string, string>>(
    await db.execute(
      sql`SELECT user_id, password FROM sysuser WHERE login_id = ${LOGIN_ID} LIMIT 1`,
    ),
  )
  if (!user) throw new Error(`Pengguna "${LOGIN_ID}" tidak ada. Jalankan npm run db:seed dulu.`)
  const allowedLocations = new Set(
    (await getLocationIdsByUser([String(user.user_id)], db)).get(String(user.user_id)) ?? [],
  )
  const candidates = rowsOf<Record<string, string>>(
    await db.execute(
      sql`SELECT purchase_id, vendor_id, location_id FROM pos_purchase WHERE status = 'CHECKED' ORDER BY purchase_id LIMIT 200`,
    ),
  )
  const po = candidates.find((row) => allowedLocations.has(String(row.location_id)))
  if (!po) {
    throw new Error(
      `Pengguna "${LOGIN_ID}" belum punya akses ke lokasi dari PO CHECKED mana pun. Jalankan npm run db:seed dulu.`,
    )
  }
  const lines = rowsOf<Record<string, string>>(
    await db.execute(
      sql`SELECT purchase_item_id, item_master_id, uom_id FROM pos_purchase_item WHERE purchase_id = ${po.purchase_id} ORDER BY purchase_item_id LIMIT 3`,
    ),
  )
  if (lines.length === 0) throw new Error(`PO ${po.purchase_id} tidak punya baris barang.`)
  return {
    purchaseId: String(po.purchase_id),
    vendorId: String(po.vendor_id),
    locationId: String(po.location_id),
    userId: String(user.user_id),
    fingerprint: computeFingerprint(PASSWORD),
    lines: lines.map((line) => ({
      purchaseItemId: String(line.purchase_item_id),
      itemMasterId: String(line.item_master_id),
      uomId: String(line.uom_id),
    })),
  }
}

let counter = 0
function pushOf(data: Template): PushInput {
  counter += 1
  const session = {
    sessionId: `${SESSION_PREFIX}${Date.now()}-${counter}`,
    deviceId: 'perf-probe',
    userId: data.userId,
    purchaseId: data.purchaseId,
    vendorId: data.vendorId,
    locationId: data.locationId,
    companyId: '0',
    receiveDate: '2025-10-25 17:00:00',
    dueDate: null,
    invoiceNumber: 'PERF',
    doNumber: 'PERF',
    finalizedAt: new Date().toISOString(),
    items: data.lines.map((line, index) => ({
      clientLineId: `line-${index + 1}`,
      purchaseItemId: line.purchaseItemId,
      itemMasterId: line.itemMasterId,
      qty: 1,
      uomPurchaseId: line.uomId,
      uomId: line.uomId,
      convQty: 1,
      convFound: true,
    })),
  } as unknown as ReceiveSessionInput
  return {
    deviceId: 'perf-probe',
    sessions: [session],
    credentials: [{ userId: data.userId, loginId: LOGIN_ID, fingerprint: data.fingerprint }],
  }
}

/** Removes the made-up rows and the documents of the probe's own pushes. Foreign keys are off for it. */
async function clean(): Promise<void> {
  const connection = await getPool().getConnection()
  try {
    await connection.query('SET FOREIGN_KEY_CHECKS = 0')
    const [own] = await connection.query(
      `SELECT receive_id FROM pos_receive WHERE note LIKE 'PDT|SESS=${SESSION_PREFIX}%'`,
    )
    const ids = (own as Array<{ receive_id: string }>).map((row) => row.receive_id)
    if (ids.length > 0) {
      await connection.query('DELETE FROM document_history WHERE ref_id IN (?)', [ids])
      await connection.query('DELETE FROM pos_receive_item WHERE receive_id IN (?)', [ids])
      await connection.query('DELETE FROM pos_receive WHERE receive_id IN (?)', [ids])
    }
    await connection.query(`DELETE FROM pos_receive_item WHERE memo = '${FILL_MARK}'`)
    await connection.query(`DELETE FROM pos_receive WHERE prefix_number = '${FILL_MARK}'`)
    await connection.query('SET FOREIGN_KEY_CHECKS = 1')
  } finally {
    connection.release()
  }
}

async function countMadeUp(): Promise<number> {
  const [row] = rowsOf<Record<string, string>>(
    await getDb().execute(
      sql.raw(`SELECT COUNT(*) AS total FROM pos_receive WHERE prefix_number = '${FILL_MARK}'`),
    ),
  )
  return Number(row?.total ?? 0)
}

/**
 * Adds made-up documents and receipt lines by copying one real document of the probe, with new
 * ids. The ids sit in the PDT range but at a time long past (millis in 1970), so they never meet an
 * id that the app mints now. Done on ONE connection, because the helper tables are temporary.
 */
async function inflate(): Promise<void> {
  const connection = await getPool().getConnection()
  try {
    await connection.query('SET FOREIGN_KEY_CHECKS = 0')
    const [templates] = await connection.query(
      `SELECT r.receive_id, (SELECT MIN(i.receive_item_id) FROM pos_receive_item i WHERE i.receive_id = r.receive_id) AS item_id
       FROM pos_receive r WHERE r.note LIKE 'PDT|SESS=${SESSION_PREFIX}%' ORDER BY r.receive_id LIMIT 1`,
    )
    const template = (templates as Array<{ receive_id: string; item_id: string }>)[0]
    if (!template) throw new Error('Belum ada dokumen contoh dari skrip ukur.')

    await connection.query('CREATE TEMPORARY TABLE perf_digits (d INT)')
    await connection.query('INSERT INTO perf_digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)')
    await connection.query('CREATE TEMPORARY TABLE perf_seq (n INT PRIMARY KEY)')
    await connection.query(
      `INSERT INTO perf_seq SELECT a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000 + f.d*100000 + 1
       FROM perf_digits a, perf_digits b, perf_digits c, perf_digits d, perf_digits e, perf_digits f`,
    )

    const base = `${minIdForApp(2) + 1000n}`
    const columnsOf = async (table: string) => {
      const [rows] = await connection.query(`SHOW COLUMNS FROM ${table}`)
      return (rows as Array<{ Field: string }>).map((row) => row.Field)
    }
    const pick = (columns: string[], alias: string, overrides: Record<string, string>) =>
      columns.map((column) => overrides[column] ?? `${alias}.${column}`).join(', ')

    const receiveColumns = await columnsOf('pos_receive')
    await timed(`${DOCS} dokumen tiruan ditambahkan`, () =>
      connection.query(
        `INSERT INTO pos_receive (${receiveColumns.join(', ')})
         SELECT ${pick(receiveColumns, 'r', {
           receive_id: `${base} + s.n`,
           note: `CONCAT('PDT|SESS=perf-fill-', s.n, ';DEV=perf;USR=1')`,
           prefix_number: `'${FILL_MARK}'`,
           number: `CONCAT('${FILL_MARK}', s.n)`,
           counter: 's.n',
         })}
         FROM pos_receive r JOIN perf_seq s ON s.n <= ${DOCS} WHERE r.receive_id = '${template.receive_id}'`,
      ),
    )
    const itemColumns = await columnsOf('pos_receive_item')
    await timed(`${ITEMS} baris barang tiruan ditambahkan`, () =>
      connection.query(
        `INSERT INTO pos_receive_item (${itemColumns.join(', ')})
         SELECT ${pick(itemColumns, 'i', {
           receive_item_id: `${base} + s.n`,
           purchase_item_id: '9000000000000 + s.n',
           item_master_id: '8000000 + (s.n % 20000)',
           memo: `'${FILL_MARK}'`,
         })}
         FROM pos_receive_item i JOIN perf_seq s ON s.n <= ${ITEMS} WHERE i.receive_item_id = '${template.item_id}'`,
      ),
    )
    await connection.query('SET FOREIGN_KEY_CHECKS = 1')
  } finally {
    connection.release()
  }
}

async function measure(data: Template, label: string): Promise<void> {
  say(`--- ${label}`)
  const answer = await timed('push 1 sesi', () => syncPush(pushOf(data)))
  if (answer.results[0]?.status !== 'SYNCED') {
    say(
      `  PERINGATAN: sesi tidak diterima (${answer.results[0]?.code}): ${answer.results[0]?.message}`,
    )
  }
  invalidateCache()
  const aggregate = await timed('agregat "sudah diterima" untuk unduhan', () =>
    getReceivedAggregate(),
  )
  say(`  agregat berisi ${aggregate.size} baris PO`)
  const started = Date.now()
  const pushes = await Promise.all(Array.from({ length: 12 }, () => syncPush(pushOf(data))))
  const failed = pushes.filter((push) => push.results[0]?.status !== 'SYNCED').length
  say(`12 push bersamaan: ${Date.now() - started} ms, ${failed} gagal`)
}

describe('perf probe', () => {
  afterAll(async () => {
    await closeDb()
  })

  it('prints how long a push and a download take on a big history', async () => {
    const problems = guard.perfGuardProblems({
      host: process.env.DB_HOST,
      dbName: process.env.DB_NAME,
      allowDb: process.env.PERF_ALLOW_DB,
      nodeEnv: process.env.NODE_ENV,
      appEnv: process.env.APP_ENV,
    }) as string[]
    if (problems.length > 0) throw new Error(`Skrip ukur ditolak: ${problems.join('; ')}`)

    say(`database ${process.env.DB_NAME} di ${process.env.DB_HOST}`)
    if (CLEAN_ONLY) {
      await clean()
      say('Semua baris tiruan dan dokumen skrip ukur sudah dihapus.')
      return
    }

    const data = await discover()
    await measure(data, 'riwayat apa adanya')

    const existing = await countMadeUp()
    if (existing > 0) {
      say(`Data tiruan sudah ada (${existing} dokumen); tidak ditambah lagi.`)
    } else {
      await inflate()
    }
    await measure(data, 'dengan data tiruan')

    say('Selesai. Hapus semua baris tiruan dengan: npm run perf:probe -- --clean')
  })
})
