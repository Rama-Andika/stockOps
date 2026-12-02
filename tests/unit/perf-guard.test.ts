import { describe, expect, it } from 'vitest'
// @ts-expect-error - ESM script without TypeScript declarations
import * as guard from '../../scripts/lib/perf-guard.mjs'

type Input = {
  host?: string
  dbName?: string
  allowDb?: string
  nodeEnv?: string
  appEnv?: string
}
// The demo database on this computer is the one case that needs no more than that.
const problems = (input: Input): string[] =>
  guard.perfGuardProblems({ dbName: 'demo', ...input }) as string[]

describe('perfGuardProblems', () => {
  it('lets the probe run against the demo database on this computer', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      expect(problems({ host })).toEqual([])
    }
    expect(problems({ host: '127.0.0.1', nodeEnv: 'development', appEnv: 'development' })).toEqual(
      [],
    )
  })

  it('refuses a database on another computer', () => {
    const found = problems({ host: '10.0.0.5' })
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('10.0.0.5')
  })

  it('refuses a database host that is not set', () => {
    expect(problems({})).toHaveLength(1)
  })

  it('refuses production and staging, whatever the host', () => {
    expect(problems({ host: '127.0.0.1', nodeEnv: 'production' })).toHaveLength(1)
    expect(problems({ host: '127.0.0.1', appEnv: 'staging' })).toHaveLength(1)
    expect(problems({ host: '127.0.0.1', appEnv: 'production' })).toHaveLength(1)
  })

  it('refuses a database other than demo, even on this computer (an SSH tunnel looks local)', () => {
    const found = problems({ host: '127.0.0.1', dbName: 'oxy_stockops' })
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('oxy_stockops')
    expect(problems({ host: '127.0.0.1', dbName: undefined })).toHaveLength(1)
  })

  it('lets another database in only when PERF_ALLOW_DB repeats its exact name', () => {
    expect(problems({ host: '127.0.0.1', dbName: 'dev_copy', allowDb: 'dev_copy' })).toEqual([])
    expect(problems({ host: '127.0.0.1', dbName: 'dev_copy', allowDb: 'dev_cop' })).toHaveLength(1)
    expect(problems({ host: '127.0.0.1', dbName: 'dev_copy', allowDb: '' })).toHaveLength(1)
  })

  it('names every reason, not only the first', () => {
    expect(
      problems({
        host: 'db.example.com',
        dbName: 'prod',
        nodeEnv: 'production',
        appEnv: 'staging',
      }),
    ).toHaveLength(4)
  })
})
