// The safety check of `npm run perf:probe`, which writes hundreds of thousands of made-up rows.
// A pure function, so that a test can try every case. No dependencies.

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1']
/** The database `npm run db:seed` fills, and the only one the probe uses without being told to. */
const DEMO_DATABASE = 'demo'

/**
 * Why the probe must not run here; an empty list when it may. It may only run against a database
 * on THIS computer, never when the environment says staging or production, and only against the
 * demo database. A host name is not enough: an SSH tunnel to a real server also answers on
 * 127.0.0.1, so any other database name needs `allowDb` (the PERF_ALLOW_DB variable) to repeat
 * that exact name on purpose.
 *
 * @param {{ host: string | undefined, dbName: string | undefined, allowDb: string | undefined, nodeEnv: string | undefined, appEnv: string | undefined }} input
 * @returns {string[]}
 */
export function perfGuardProblems({ host, dbName, allowDb, nodeEnv, appEnv }) {
  /** @type {string[]} */
  const problems = []
  if (!LOCAL_HOSTS.includes(host ?? '')) {
    problems.push(
      `DB_HOST adalah "${host ?? ''}", bukan komputer ini (${LOCAL_HOSTS.join(', ')}); skrip ukur hanya boleh memakai database pengembangan`,
    )
  }
  const name = dbName ?? ''
  if (name !== DEMO_DATABASE && name !== allowDb) {
    problems.push(
      `DB_NAME adalah "${name}", bukan "${DEMO_DATABASE}"; untuk database pengembangan lain isi PERF_ALLOW_DB dengan nama yang sama persis`,
    )
  }
  if (nodeEnv === 'production') {
    problems.push('NODE_ENV adalah production')
  }
  if (appEnv === 'staging' || appEnv === 'production') {
    problems.push(`APP_ENV adalah ${appEnv}`)
  }
  return problems
}
