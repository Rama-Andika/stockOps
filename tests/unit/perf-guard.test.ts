import { describe, expect, it } from 'vitest'
// @ts-expect-error - ESM script without TypeScript declarations
import * as guard from '../../scripts/lib/perf-guard.mjs'

type Input = { host?: string; nodeEnv?: string; appEnv?: string }
const problems = (input: Input): string[] => guard.perfGuardProblems(input)

describe('perfGuardProblems', () => {
  it('lets the probe run against a database on this computer', () => {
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

  it('names every reason, not only the first', () => {
    expect(
      problems({ host: 'db.example.com', nodeEnv: 'production', appEnv: 'staging' }),
    ).toHaveLength(3)
  })
})
