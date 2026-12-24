// The columns StockOps adds to two tables of the admin (ERP) database, and how they get there.
//
// WHY. The id of the PDT session that wrote a document is what makes a re-sent push harmless. It
// used to live only inside `note`, and the ERP removes characters from every form field it saves,
// so an ordinary approval could break it. The ERP writes its own column lists, so it neither reads
// nor overwrites these columns.
//
// The server adds them when it starts (scripts/serve.mjs). A database user without the right to
// ALTER keeps working for everything except pushes, which wait on the devices; the DBA can then run
// scripts/sql/stockops-columns.sql by hand. tests/unit/pdt-columns.test.ts keeps both in step.

import { pathToFileURL } from 'node:url'

const ONLINE = 'ALGORITHM=INPLACE, LOCK=NONE'

export const PDT_SCHEMA = [
  {
    table: 'pos_receive',
    column: 'pdt_session_id',
    sql: `ALTER TABLE pos_receive ADD COLUMN pdt_session_id VARCHAR(64) NULL, ${ONLINE}`,
  },
  {
    table: 'pos_receive',
    index: 'uq_stockops_receive_session',
    sql: `ALTER TABLE pos_receive ADD UNIQUE KEY uq_stockops_receive_session (pdt_session_id), ${ONLINE}`,
  },
  {
    table: 'pos_transfer',
    column: 'pdt_session_id',
    sql: `ALTER TABLE pos_transfer ADD COLUMN pdt_session_id VARCHAR(64) NULL, ${ONLINE}`,
  },
  {
    table: 'pos_transfer',
    column: 'pdt_doc_type',
    sql: `ALTER TABLE pos_transfer ADD COLUMN pdt_doc_type VARCHAR(3) NULL, ${ONLINE}`,
  },
  {
    table: 'pos_transfer',
    index: 'uq_stockops_transfer_session',
    sql: `ALTER TABLE pos_transfer ADD UNIQUE KEY uq_stockops_transfer_session (pdt_session_id), ${ONLINE}`,
  },
]

/** MySQL error numbers for "this column / index is already there" (another process was faster). */
const ALREADY_THERE = [1060, 1061]

async function exists(connection, step) {
  const [view, key, name] = step.column
    ? ['COLUMNS', 'COLUMN_NAME', step.column]
    : ['STATISTICS', 'INDEX_NAME', step.index]
  const [rows] = await connection.query(
    `SELECT 1 FROM information_schema.${view}
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND ${key} = ? LIMIT 1`,
    [step.table, name],
  )
  return rows.length > 0
}

/**
 * Adds whatever is missing to the database the connection is using. Safe to run any number of
 * times.
 *
 * @returns {Promise<string[]>} the statements that were run
 */
export async function ensurePdtColumns(connection) {
  // An ALTER waits for every open transaction on the table. Waiting long would queue the ERP behind
  // this statement, so give up quickly and try again later.
  await connection.query('SET SESSION lock_wait_timeout = 5')
  const applied = []
  for (const step of PDT_SCHEMA) {
    if (await exists(connection, step)) continue
    try {
      await connection.query(step.sql)
      applied.push(step.sql)
    } catch (error) {
      if (!ALREADY_THERE.includes(error?.errno)) throw error
    }
  }
  return applied
}

/**
 * Connects with the DB_* settings and adds the columns. Never throws and never stops the server:
 * a failure is logged and, with `retry`, tried again every minute (the database may start later
 * than the app, or the ALTER right may be granted later).
 *
 * @returns {Promise<boolean>} true when the columns are in place
 */
export async function startPdtColumns(env = process.env, { retry = true } = {}) {
  if (!env.DB_NAME || !env.DB_USER) {
    console.log('[serve] Kolom StockOps tidak diperiksa: DB_NAME / DB_USER belum diisi.')
    return false
  }
  try {
    const { default: mysql } = await import('mysql2/promise')
    const connection = await mysql.createConnection({
      host: env.DB_HOST || '127.0.0.1',
      port: Number(env.DB_PORT || 3306),
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      database: env.DB_NAME,
      connectTimeout: 5000,
    })
    try {
      const applied = await ensurePdtColumns(connection)
      // Always one line: after a failed attempt it is the only sign that the columns are there now,
      // also when a DBA added them by hand.
      console.log(
        applied.length > 0
          ? `[serve] Kolom StockOps dipasang (${applied.length} langkah).`
          : '[serve] Kolom StockOps sudah terpasang.',
      )
      return true
    } finally {
      await connection.end()
    }
  } catch (error) {
    console.error(
      `[serve] Kolom StockOps belum bisa dipasang (${error?.code ?? error?.message}). Pengiriman dokumen ditahan.`,
    )
    if (retry) setTimeout(() => void startPdtColumns(env), 60_000).unref()
    return false
  }
}

// Run directly (development database, settings from .env): `npm run db:columns`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await import('dotenv/config')
  const ready = await startPdtColumns(process.env, { retry: false })
  process.exitCode = ready ? 0 : 1
}
