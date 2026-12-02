import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error - ESM script without TypeScript declarations
import * as sqlFile from '../../scripts/lib/sql-file.mjs'

const readSql = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../scripts/sql/${name}`, import.meta.url)), 'utf8')

type IndexInfo = { action: string; name: string; table: string } | null

describe('readSqlStatements', () => {
  it('drops comment lines and splits at the semicolons', () => {
    const text = '-- a comment\nCREATE INDEX a ON t (c);\n\n-- another\nDROP INDEX a ON t;\n'
    expect(sqlFile.readSqlStatements(text)).toEqual([
      'CREATE INDEX a ON t (c)',
      'DROP INDEX a ON t',
    ])
  })

  it('copes with Windows line endings and with a statement over several lines', () => {
    const text = 'CREATE INDEX a\r\n  ON t (c);\r\n'
    expect(sqlFile.readSqlStatements(text)).toEqual(['CREATE INDEX a\n  ON t (c)'])
  })

  it('returns nothing for a file of comments', () => {
    expect(sqlFile.readSqlStatements('-- only\n-- comments\n')).toEqual([])
  })
})

describe('parseIndexStatement', () => {
  it('reads the action, the index and the table', () => {
    expect(
      sqlFile.parseIndexStatement('CREATE INDEX idx_a ON pos_receive (x, y) ALGORITHM=INPLACE'),
    ).toEqual({
      action: 'CREATE',
      name: 'idx_a',
      table: 'pos_receive',
    })
    expect(sqlFile.parseIndexStatement('drop index idx_a on pos_receive')).toEqual({
      action: 'DROP',
      name: 'idx_a',
      table: 'pos_receive',
    })
  })

  it('answers null for any other statement', () => {
    expect(sqlFile.parseIndexStatement('SELECT 1')).toBeNull()
    expect(sqlFile.parseIndexStatement('DROP TABLE pos_receive')).toBeNull()
  })
})

describe('scripts/sql: the files the DBA receives', () => {
  const create = sqlFile.readSqlStatements(readSql('stockops-indexes.sql')) as string[]
  const rollback = sqlFile.readSqlStatements(readSql('stockops-indexes-rollback.sql')) as string[]
  const check = sqlFile.readSqlStatements(readSql('stockops-indexes-check.sql')) as string[]

  it('creates two indexes and nothing else', () => {
    const parsed = create.map((statement) => sqlFile.parseIndexStatement(statement) as IndexInfo)
    expect(parsed.every((info) => info?.action === 'CREATE')).toBe(true)
    expect(parsed.map((info) => `${info?.table}.${info?.name}`)).toEqual([
      'pos_receive_item.idx_stockops_receive_item_purchase_item',
      'pos_receive.idx_stockops_receive_prefix_counter',
    ])
  })

  it('builds every index online, so that it fails instead of locking a table that cannot', () => {
    for (const statement of create) {
      expect(statement).toContain('ALGORITHM=INPLACE')
      expect(statement).toContain('LOCK=NONE')
    }
  })

  it('uses no IF NOT EXISTS, which MySQL 5.7 does not know', () => {
    expect(readSql('stockops-indexes.sql').replace(/--.*$/gm, '')).not.toMatch(/IF\s+NOT\s+EXISTS/i)
  })

  it('has a rollback that drops exactly the indexes that are created', () => {
    const created = create.map((statement) => sqlFile.parseIndexStatement(statement) as IndexInfo)
    const dropped = rollback.map((statement) => sqlFile.parseIndexStatement(statement) as IndexInfo)
    expect(dropped.every((info) => info?.action === 'DROP')).toBe(true)
    expect(dropped.map((info) => `${info?.table}.${info?.name}`)).toEqual(
      created.map((info) => `${info?.table}.${info?.name}`),
    )
  })

  it('has a check file that only reads', () => {
    expect(check.length).toBeGreaterThan(0)
    for (const statement of check) expect(statement).toMatch(/^SELECT\b/i)
  })

  it('names the indexes so that the DBA can tell they belong to StockOps', () => {
    for (const statement of create) {
      expect((sqlFile.parseIndexStatement(statement) as IndexInfo)?.name).toMatch(/^idx_stockops_/)
    }
  })
})
