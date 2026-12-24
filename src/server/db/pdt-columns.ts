import { sql } from 'drizzle-orm'
import type { Database } from '~/server/db/client'
import { rowsOf } from '~/server/db/rows'

let ready = false

/**
 * True when the columns StockOps adds to the admin database (scripts/lib/pdt-columns.mjs) are
 * there. Only "yes" is remembered, so a server that started without them notices when they arrive.
 */
export async function hasPdtColumns(db: Database): Promise<boolean> {
  if (ready) return true
  const rows = rowsOf<{ total: number | string }>(
    await db.execute(sql`
      SELECT COUNT(*) AS total FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND ((TABLE_NAME = 'pos_receive' AND COLUMN_NAME = 'pdt_session_id')
          OR (TABLE_NAME = 'pos_transfer' AND COLUMN_NAME IN ('pdt_session_id', 'pdt_doc_type')))
    `),
  )
  ready = Number(rows[0]?.total ?? 0) === 3
  return ready
}

/** For tests that remove the columns. */
export function resetPdtColumnsCache(): void {
  ready = false
}
