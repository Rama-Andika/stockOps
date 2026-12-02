import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const serverDir = fileURLToPath(new URL('../../src/server', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : []
  })
}

/** "functions/sync.ts:12" for every line of src/server that matches `pattern`. */
function linesMatching(pattern: RegExp): string[] {
  const found: string[] = []
  for (const file of sourceFiles(serverDir)) {
    const name = relative(serverDir, file).split('\\').join('/')
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (pattern.test(line)) found.push(`${name}:${index + 1}`)
    })
  }
  return found
}

describe('server logging guard', () => {
  it('has no console call: every server log goes through createLogger', () => {
    expect(linesMatching(/\bconsole\.\w+\(/)).toEqual([])
  })

  it('creates a logger inside the handler in src/server/functions, never at module level', () => {
    // A module-level call survives in the browser bundle: TanStack Start only removes code that is
    // used inside a handler. Services (src/server/services) are never imported by the browser.
    const found = linesMatching(/^(const|let|var) \w+ = createLogger\(/)
    expect(found.filter((where) => where.startsWith('functions/'))).toEqual([])
  })
})
