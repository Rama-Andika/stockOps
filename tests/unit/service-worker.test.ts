import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

/** public/sw.js run against fake browser globals: no browser and no build needed. */
const SOURCE = readFileSync('public/sw.js', 'utf8')
const ASSETS = ['/assets/app.js', '/assets/route.js']

/** What scripts/stamp-sw.mjs does to the file during a build. */
function stamp(values: Record<string, string>): string {
  let source = SOURCE
  for (const [name, value] of Object.entries(values)) {
    source = source.replace(new RegExp(`const ${name} = '[^']*'`), `const ${name} = '${value}'`)
  }
  return source
}

type Listener = (event: { waitUntil: (work: Promise<unknown>) => void }) => void

interface Scenario {
  /** URL whose download fails because the network drops. */
  unreachable?: string
  /** URL the server answers with 404. */
  missing?: string
  /** Caches already on the device. */
  cacheNames?: string[]
}

function runWorker(source: string, scenario: Scenario = {}) {
  const listeners: Record<string, Listener> = {}
  const stored: string[] = []
  const cacheNames = new Set(scenario.cacheNames)
  runInNewContext(source, {
    self: {
      addEventListener: (type: string, listener: Listener) => {
        listeners[type] = listener
      },
      clients: { claim: async () => undefined },
    },
    caches: {
      open: async () => ({
        put: async (url: string) => {
          stored.push(url)
        },
      }),
      keys: async () => [...cacheNames],
      delete: async (name: string) => cacheNames.delete(name),
    },
    Request: class {
      url: string
      constructor(url: string) {
        this.url = url
      }
    },
    fetch: async ({ url }: { url: string }) => {
      if (url === scenario.unreachable) throw new TypeError('Failed to fetch')
      if (url === scenario.missing) return new Response('', { status: 404 })
      return new Response(url.endsWith('precache-manifest.json') ? JSON.stringify(ASSETS) : 'ok')
    },
  })
  const dispatch = (type: string): Promise<unknown> => {
    let work: Promise<unknown> = Promise.resolve()
    listeners[type]!({
      waitUntil: (promise) => {
        work = promise
      },
    })
    return work
  }
  return { dispatch, stored, cacheNames }
}

const BUILT = stamp({ APP_VERSION: '1.2.3', BUILD_TIME: 'now' })

describe('service worker: install', () => {
  it('menyimpan halaman utama dan semua file build', async () => {
    const worker = runWorker(BUILT)
    await worker.dispatch('install')

    expect(worker.stored).toEqual(expect.arrayContaining(['/_shell.html', ...ASSETS]))
  })

  it.each<[string, Scenario]>([
    ['satu file build tidak bisa diunduh', { unreachable: '/assets/route.js' }],
    ['satu file build dijawab 404', { missing: '/assets/route.js' }],
    ['halaman utama tidak bisa diunduh', { unreachable: '/_shell.html' }],
    ['daftar file build tidak bisa diunduh', { unreachable: '/precache-manifest.json' }],
  ])('GAGAL bila %s, sehingga versi lama tetap dipakai', async (_name, scenario) => {
    await expect(runWorker(BUILT, scenario).dispatch('install')).rejects.toThrow()
  })

  it('tetap berhasil bila hanya sebuah ikon yang gagal', async () => {
    const worker = runWorker(BUILT, { unreachable: '/icon.svg' })

    await expect(worker.dispatch('install')).resolves.toBeUndefined()
  })

  it('tetap berhasil di mode dev, yang tidak punya daftar file build', async () => {
    const worker = runWorker(SOURCE, { missing: '/precache-manifest.json' })

    await expect(worker.dispatch('install')).resolves.toBeUndefined()
  })
})

describe('service worker: activate', () => {
  async function cachesLeft(tenant: string, cacheNames: string[]): Promise<string[]> {
    const source = stamp({ APP_VERSION: '1.2.3', BUILD_TIME: 'now', TENANT_SLUG: tenant })
    const worker = runWorker(source, { cacheNames })
    await worker.dispatch('activate')
    return [...worker.cacheNames]
  }

  it('hanya menghapus cache lama miliknya, bukan milik staging di sebelahnya', async () => {
    const left = await cachesLeft('oxy-stockops-unclejo', [
      'stockops|oxy-stockops-unclejo|1.2.3|now-shell',
      'stockops|oxy-stockops-unclejo|1.2.2|before-shell',
      'stockops-oxy-stockops-unclejo-1.2.2-before-assets',
      'stockops|oxy-stockops-unclejo.dev|1.2.3|now-shell',
      'stockops-oxy-stockops-unclejo.dev-1.2.2-before-shell',
    ])

    expect(left).toEqual([
      'stockops|oxy-stockops-unclejo|1.2.3|now-shell',
      'stockops|oxy-stockops-unclejo.dev|1.2.3|now-shell',
      'stockops-oxy-stockops-unclejo.dev-1.2.2-before-shell',
    ])
  })

  it('tanpa subpath: membersihkan nama format lama, bukan cache milik subpath lain', async () => {
    const left = await cachesLeft('', [
      'stockops-1.2.2-before-shell',
      'stockops-dev-dev-assets',
      'stockops-oxy-stockops-unclejo-1.2.2-before-shell',
      'stockops|oxy-stockops-unclejo|1.2.2|before-shell',
    ])

    expect(left).toEqual([
      'stockops-oxy-stockops-unclejo-1.2.2-before-shell',
      'stockops|oxy-stockops-unclejo|1.2.2|before-shell',
    ])
  })
})
