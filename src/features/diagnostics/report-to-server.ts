import { localRepo } from '~/data/local-repo'
import { reportClientErrorFn } from '~/server/functions/client-error'
import { createClientErrorReporter, type ClientErrorReport } from './client-error-reporter'

/**
 * One reporter per page load: the cap on reports and the "same error once" memory live in it.
 * The credentials are the ones the sync engine sends too; the server uses them to check that this
 * is a known device before it writes anything into its log.
 */
const reporter = createClientErrorReporter(async (report) => {
  const cached = await localRepo.listCredentials()
  await reportClientErrorFn({
    data: {
      ...report,
      credentials: cached.map(({ userId, loginId, fingerprint }) => ({
        userId,
        loginId,
        fingerprint,
      })),
    },
  })
})

/**
 * Sends an uncaught browser error to the server log, when the device is online. Offline there is
 * nothing to send to; the entry in the local diagnostics trail is still written by the caller.
 */
export function reportClientError(error: unknown, origin: ClientErrorReport['origin']): void {
  if (typeof window === 'undefined' || navigator.onLine === false) return
  reporter.report(error, origin, window.location.pathname, navigator.userAgent)
}
