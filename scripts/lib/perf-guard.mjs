// The safety check of `npm run perf:probe`, which writes hundreds of thousands of made-up rows.
// A pure function, so that a test can try every case. No dependencies.

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1']

/**
 * Why the probe must not run here; an empty list when it may. It may only run against a database
 * on THIS computer, and never when the environment says staging or production.
 *
 * @param {{ host: string | undefined, nodeEnv: string | undefined, appEnv: string | undefined }} input
 * @returns {string[]}
 */
export function perfGuardProblems({ host, nodeEnv, appEnv }) {
  /** @type {string[]} */
  const problems = []
  if (!LOCAL_HOSTS.includes(host ?? '')) {
    problems.push(
      `DB_HOST adalah "${host ?? ''}", bukan komputer ini (${LOCAL_HOSTS.join(', ')}); skrip ukur hanya boleh memakai database pengembangan`,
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
