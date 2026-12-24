// Test database schema creation utilities.
//
// Key principles:
// - Production database (`demo`) is NEVER modified. We only read its DDL
//   via SHOW CREATE TABLE to replicate table structures in the test schema.
// - Table names in the test schema are IDENTICAL to production, so that
//   the same Drizzle code/schema can be tested as-is.
// - Foreign keys are stripped in the test schema so as not to depend on other
//   tables that are not cloned.

import { readFileSync } from 'node:fs'
import mysql from 'mysql2/promise'
import 'dotenv/config'
import { ensurePdtColumns } from './pdt-columns.mjs'
import { readSqlStatements } from './sql-file.mjs'

export const CLONED_TABLES = [
  'document_history',
  'pos_purchase',
  'pos_purchase_item',
  'pos_receive',
  'pos_receive_item',
  'pos_item_master',
  'pos_unit',
  'vendor',
  'pos_vendor_item',
  'sysuser',
  'segment',
  'segment_detail',
  'segment_user',
  'pos_location',
  'pos_transfer',
  'pos_transfer_item',
  'pos_stock',
]

export function resolveDbConfig() {
  const host = process.env.DB_HOST || '127.0.0.1'
  const port = Number.parseInt(process.env.DB_PORT || '3306', 10)
  const user = process.env.DB_USER || 'root'
  const password = process.env.DB_PASSWORD || 'root'
  const production = process.env.DB_NAME || 'demo'
  const test = process.env.DB_TEST_NAME || 'stockops_test'

  if (test === production) {
    throw new Error(`DB_TEST_NAME tidak boleh sama dengan DB_NAME (${production})`)
  }
  if (!/test/i.test(test)) {
    // Extra safety guard: test schema name must contain "test".
    throw new Error(`Nama schema uji tidak aman: "${test}" (harus mengandung "test")`)
  }
  return { host, port, user, password, production, test }
}

function stripForeignKeys(ddl) {
  return ddl.replace(
    /,\s*CONSTRAINT\s+`[^`]+`\s+FOREIGN\s+KEY\s+\([^)]*\)\s+REFERENCES\s+`[^`]+`\s+\([^)]*\)/gi,
    '',
  )
}

export async function createTestSchema(options = {}) {
  const { log = () => {} } = options
  const config = resolveDbConfig()
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    multipleStatements: false,
  })

  try {
    log(`Membuat schema uji "${config.test}" (meniru DDL dari "${config.production}")`)
    await connection.query(`DROP DATABASE IF EXISTS \`${config.test}\``)
    await connection.query(
      `CREATE DATABASE \`${config.test}\` CHARACTER SET latin1 COLLATE latin1_swedish_ci`,
    )
    await connection.query(`USE \`${config.test}\``)
    await connection.query('SET FOREIGN_KEY_CHECKS = 0')

    for (const table of CLONED_TABLES) {
      const [rows] = await connection.query(
        `SHOW CREATE TABLE \`${config.production}\`.\`${table}\``,
      )
      const ddlRaw = rows[0]?.['Create Table']
      if (!ddlRaw) throw new Error(`Gagal membaca DDL untuk tabel ${table}`)
      const ddl = stripForeignKeys(ddlRaw)
      await connection.query(`DROP TABLE IF EXISTS \`${table}\``)
      await connection.query(ddl)
      log(`  - ${table} ok`)
    }

    // The indexes that StockOps asks the ERP's DBA for (scripts/sql/stockops-indexes.sql), so the
    // tests run against the same indexes as a tenant that has them.
    const indexSql = readFileSync(new URL('../sql/stockops-indexes.sql', import.meta.url), 'utf8')
    for (const statement of readSqlStatements(indexSql)) {
      try {
        await connection.query(statement)
      } catch (error) {
        // 1061 = duplicate key name: the cloned table already has the index, because the database
        // it was cloned from got it from the DBA. That is the state this step wants.
        if (error?.errno !== 1061) throw error
      }
    }

    // The columns the server adds at start-up.
    await ensurePdtColumns(connection)

    await connection.query('SET FOREIGN_KEY_CHECKS = 1')
    return config
  } finally {
    await connection.end()
  }
}

export async function dropTestSchema(options = {}) {
  const { log = () => {} } = options
  const config = resolveDbConfig()
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
  })
  try {
    await connection.query(`DROP DATABASE IF EXISTS \`${config.test}\``)
    log(`Schema uji "${config.test}" dihapus`)
  } finally {
    await connection.end()
  }
}

// Run directly: `node scripts/setup-test-db.mjs`
const invokedDirectly =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href
if (invokedDirectly) {
  createTestSchema({ log: console.log })
    .then((config) => {
      console.log(`Selesai. Schema uji siap: ${config.test}`)
    })
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
