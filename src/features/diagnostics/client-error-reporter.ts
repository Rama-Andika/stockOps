import { CLIENT_ERROR_LIMITS, type ClientErrorInput } from '~/core/contracts/schemas'

/** What the browser tells the server about one error; the credentials are added when sending. */
export type ClientErrorReport = Omit<ClientErrorInput, 'credentials'>

/** Sends one report. May reject: the reporter swallows that. */
export type SendReport = (report: ClientErrorReport) => Promise<void>

/**
 * One page load sends at most this many reports. A loop of errors must not become a loop of
 * requests, and the reports themselves must never be able to start another loop.
 */
export const MAX_REPORTS_PER_PAGE = 10

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

export function toReport(
  error: unknown,
  origin: ClientErrorReport['origin'],
  route: string,
  userAgent?: string,
): ClientErrorReport {
  const real = error instanceof Error ? error : null
  const report: ClientErrorReport = {
    origin,
    name: cut(real?.name || 'NonError', CLIENT_ERROR_LIMITS.name),
    message: cut(real ? real.message : String(error), CLIENT_ERROR_LIMITS.message),
    route: cut(route, CLIENT_ERROR_LIMITS.route),
  }
  if (real?.stack) report.stack = cut(real.stack, CLIENT_ERROR_LIMITS.stack)
  if (userAgent) report.userAgent = cut(userAgent, CLIENT_ERROR_LIMITS.userAgent)
  return report
}

export type ClientErrorReporter = {
  /** Fire and forget: never throws, never rejects. */
  report(
    error: unknown,
    origin: ClientErrorReport['origin'],
    route: string,
    userAgent?: string,
  ): void
}

export function createClientErrorReporter(
  send: SendReport,
  maxReports = MAX_REPORTS_PER_PAGE,
): ClientErrorReporter {
  const seen = new Set<string>()
  let sent = 0

  return {
    report(error, origin, route, userAgent) {
      const report = toReport(error, origin, route, userAgent)
      // The same error is reported once per page load.
      const key = `${report.origin}|${report.name}|${report.message}|${report.route}`
      if (seen.has(key) || sent >= maxReports) return
      seen.add(key)
      sent += 1
      // An async wrapper, not `send(report).catch(...)`: a sender that throws before it returns a
      // promise must not escape either.
      void (async () => {
        try {
          await send(report)
        } catch {
          // Reporting is best effort; see MAX_REPORTS_PER_PAGE.
        }
      })()
    },
  }
}
