// Measures how StockOps behaves on a big history, on the DEVELOPMENT database only.
//
//   npm run perf:probe                       fills made-up rows (200000 documents, 600000 lines) and prints timings
//   npm run perf:probe -- --docs 50000 --items 150000
//   npm run perf:probe -- --clean            removes every row the probe made
//
// It reads .env only (the development database), never .env.production or .env.staging, and it
// refuses to start unless the database is on this computer, is named "demo" (another name needs
// PERF_ALLOW_DB=<that name>, because an SSH tunnel to a real server also looks local) and the
// environment is not staging or production (scripts/lib/perf-guard.mjs). The measuring itself is tests/perf/perf-probe.perf.ts,
// run by Vitest with vitest.perf.config.ts. It needs the demo data first: npm run db:seed.
// See docs/invariants/sync-concurrency.md.

import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import 'dotenv/config'
import { perfGuardProblems } from './lib/perf-guard.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MAX_ROWS = 1_000_000

const USAGE = `Pemakaian: npm run perf:probe -- [--docs <jumlah>] [--items <jumlah>] [--clean]

  --docs <jumlah>   dokumen penerimaan tiruan yang ditambahkan (bawaan 200000, paling banyak ${MAX_ROWS})
  --items <jumlah>  baris barang tiruan yang ditambahkan (bawaan 600000, paling banyak ${MAX_ROWS})
  --clean           hapus semua baris yang dibuat skrip ini, lalu berhenti

Hanya untuk database pengembangan di komputer ini; butuh data demo (npm run db:seed).`

/** @param {string | undefined} text @param {number} fallback @returns {number | null} */
function rowCount(text, fallback) {
  if (text === undefined) return fallback
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= MAX_ROWS ? n : null
}

function main() {
  let parsed
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        docs: { type: 'string' },
        items: { type: 'string' },
        clean: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return 2
  }
  const { values } = parsed
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const docs = rowCount(values.docs, 200_000)
  const items = rowCount(values.items, 600_000)
  if (docs === null || items === null) {
    console.error(`Jumlah baris harus bilangan bulat 1 sampai ${MAX_ROWS}.\n${USAGE}`)
    return 2
  }

  const problems = perfGuardProblems({
    host: process.env.DB_HOST,
    dbName: process.env.DB_NAME,
    allowDb: process.env.PERF_ALLOW_DB,
    nodeEnv: process.env.NODE_ENV,
    appEnv: process.env.APP_ENV,
  })
  if (problems.length > 0) {
    console.error('[perf] DITOLAK, skrip ukur tidak boleh jalan di sini:')
    for (const problem of problems) console.error(`[perf]   - ${problem}`)
    return 1
  }

  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      '--config',
      'vitest.perf.config.ts',
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        PERF_DOCS: String(docs),
        PERF_ITEMS: String(items),
        PERF_CLEAN: values.clean ? '1' : '0',
      },
    },
  )
  return result.status ?? 1
}

process.exitCode = main()
