import { classifyError } from './classify-error'
import { currentRequestId } from './log-context'

/**
 * `message` with a reference the operator can read out and IT can search for:
 * "Server gagal ... (Kode: DB_UNAVAILABLE#20261125-101530-k7q2m)". The part after the "#" is the
 * request id that every log line of this request carries; outside a request (dev server, tests)
 * there is no id and the reference is just the category.
 */
export function withReference(message: string, error: unknown): string {
  const id = currentRequestId()
  return `${message} (Kode: ${classifyError(error)}${id ? `#${id}` : ''})`
}
