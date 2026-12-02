import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb } from '~/server/db/client'
// @ts-expect-error - ESM script without TypeScript declarations
import * as sqlFile from '../../scripts/lib/sql-file.mjs'
import { queryRows } from './helpers'

describe('the test schema has the indexes of scripts/sql/stockops-indexes.sql', () => {
  afterAll(async () => {
    await closeDb()
  })

  it('has every index of the file, on the columns the file names', async () => {
    const text = readFileSync(
      fileURLToPath(new URL('../../scripts/sql/stockops-indexes.sql', import.meta.url)),
      'utf8',
    )
    const wanted = (sqlFile.readSqlStatements(text) as string[]).map((statement) => ({
      info: sqlFile.parseIndexStatement(statement) as { name: string; table: string },
      columns:
        /\(([^)]*)\)/
          .exec(statement)?.[1]
          ?.split(',')
          .map((c) => c.trim()) ?? [],
    }))
    expect(wanted).toHaveLength(2)

    for (const { info, columns } of wanted) {
      const rows = await queryRows<{ Column_name: string; Seq_in_index: number | string }>(
        sql.raw(`SHOW INDEX FROM ${info.table} WHERE Key_name = '${info.name}'`),
      )
      const found = rows
        .sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
        .map((row) => row.Column_name)
      expect(found, `${info.table}.${info.name}`).toEqual(columns)
    }
  })
})
