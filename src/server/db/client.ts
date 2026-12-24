import { createHash } from 'node:crypto'
import mysql from 'mysql2/promise'
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2'
import type { RowDataPacket } from 'mysql2/promise'
import * as schema from '~/server/db/schema'
import {
  assertDistinctAppIdx,
  assertProductionSecrets,
  isProductionRuntime,
  serverEnv,
} from '~/server/env'
import { createLogger } from '~/server/logging/logger'

export type Database = MySql2Database<typeof schema>

let poolInstance: mysql.Pool | undefined
let dbInstance: Database | undefined

/**
 * Connections in the pool. A receiving session pins THREE of them while it runs (two named locks
 * and the transaction, see CONNECTIONS_PER_SESSION in src/server/services/sync-service.ts), and
 * only SYNC_MAX_CONCURRENT_SESSIONS sessions run at once, so pushes use at most 9. The remaining
 * 6 are for downloads and logins, which need one connection for a moment. One MariaDB server may
 * serve several tenants, each with its own pool, so keep max_connections above tenants x this.
 */
export const DB_POOL_LIMIT = 15

/**
 * The MySQL pool. `supportBigNumbers` + `bigNumberStrings` are MANDATORY: without them the
 * driver hands back BIGINT ids as JavaScript numbers, which silently rounds away their last
 * digits. The corruption is invisible at the call site — the id simply stops matching any row.
 */
function createMysqlPool(database: string = serverEnv.database): mysql.Pool {
  return mysql.createPool({
    host: serverEnv.host,
    port: serverEnv.port,
    user: serverEnv.user,
    password: serverEnv.password,
    database,
    waitForConnections: true,
    connectionLimit: DB_POOL_LIMIT,
    queueLimit: 0,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    charset: 'utf8mb4',
    multipleStatements: false,
  })
}

export function getPool(): mysql.Pool {
  if (!poolInstance) {
    assertDistinctAppIdx()
    // Fail closed: never open the production pool with development defaults.
    if (isProductionRuntime()) {
      try {
        assertProductionSecrets()
      } catch (error) {
        createLogger('env').error(
          { reason: error instanceof Error ? error.message : String(error) },
          'konfigurasi produksi ditolak',
        )
        throw error
      }
    }
    poolInstance = createMysqlPool()
  }
  return poolInstance
}

export function getDb(): Database {
  if (!dbInstance) {
    dbInstance = drizzle(getPool(), { schema, mode: 'default' })
  }
  return dbInstance
}

export async function closeDb(): Promise<void> {
  if (poolInstance) {
    const pool = poolInstance
    poolInstance = undefined
    dbInstance = undefined
    await pool.end()
  }
}

/**
 * Lock names are shared by the whole database SERVER, not by one database: without the database in
 * the name, another tenant (or staging next to production) would block this one. Hashed because
 * MySQL 5.7 allows at most 64 characters.
 */
export function serverLockName(name: string, database: string = serverEnv.database): string {
  return `stockops:${createHash('sha1').update(`${database}\n${name}`).digest('hex')}`
}

/**
 * MySQL named lock (GET_LOCK) to serialize critical sections:
 * - document numbers (counter) across processes/instances
 * - a single session so it is not processed concurrently twice (idempotency)
 *
 * GET_LOCK is global per lock name, so it is safe even if its connection differs
 * from the transaction connection. The name is put through `serverLockName` here, so callers pass a
 * short readable name.
 */
export async function withNamedLock<T>(
  name: string,
  fn: () => Promise<T>,
  timeoutSeconds = 10,
): Promise<T> {
  const connection = await getPool().getConnection()
  const serverName = serverLockName(name)
  try {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [
      serverName,
      timeoutSeconds,
    ])
    const acquired = rows[0]?.acquired
    if (acquired !== 1 && acquired !== '1') {
      throw new Error(`Gagal memperoleh lock "${name}" (timeout ${timeoutSeconds}s)`)
    }
    return await fn()
  } finally {
    try {
      await connection.query('SELECT RELEASE_LOCK(?)', [serverName])
    } finally {
      connection.release()
    }
  }
}
