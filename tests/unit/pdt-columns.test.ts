import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error - ESM script without TypeScript declarations
import * as columns from '../../scripts/lib/pdt-columns.mjs'
// @ts-expect-error - ESM script without TypeScript declarations
import * as sqlFile from '../../scripts/lib/sql-file.mjs'

describe('kolom StockOps di database ERP', () => {
  it('berkas SQL untuk DBA sama dengan yang dijalankan server', () => {
    const file = readFileSync(
      new URL('../../scripts/sql/stockops-columns.sql', import.meta.url),
      'utf8',
    )

    const statements = (columns.PDT_SCHEMA as { sql: string }[]).map((step) => step.sql)

    expect(sqlFile.readSqlStatements(file)).toEqual(statements)
  })
})
