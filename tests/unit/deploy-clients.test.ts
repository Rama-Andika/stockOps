import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const clients: Record<string, Record<string, string>> = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../scripts/deploy/clients.json', import.meta.url)),
    'utf8',
  ),
)
const deployments = Object.values(clients).flatMap((paths) => Object.values(paths))

describe('scripts/deploy/clients.json', () => {
  it('names every client with lowercase letters, digits and dashes', () => {
    for (const name of Object.keys(clients)) expect(name).toMatch(/^[a-z][a-z0-9-]*$/)
  })

  it('gives every client a staging or a production path, and nothing else', () => {
    for (const [name, paths] of Object.entries(clients)) {
      const environments = Object.keys(paths)
      expect(environments.length, name).toBeGreaterThan(0)
      for (const env of environments) expect(['staging', 'production'], name).toContain(env)
    }
  })

  it('writes every path as one "/name" of lowercase letters, digits, dots and dashes', () => {
    for (const path of deployments) expect(path).toMatch(/^\/[a-z0-9][a-z0-9.-]*$/)
  })

  it('gives no two deployments the same path, because the PDT database name follows it', () => {
    expect(new Set(deployments).size).toBe(deployments.length)
  })

  // The whole list, so a new client fails here until its paths are written down too.
  it('never changes a path that PDT devices already use', () => {
    expect(clients).toEqual({
      unclejo: {
        staging: '/oxy-stockops-unclejo.staging',
        production: '/oxy-stockops-unclejo',
      },
    })
  })
})
