import { createServerFn } from '@tanstack/react-start'
import { clientErrorInputSchema } from '~/core/contracts/schemas'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { UNAUTHORIZED_MESSAGE, assertAuthorizedDevice } from '~/server/services/auth-service'

/**
 * Receives an error that happened in the browser and writes it into the server log, so IT can read
 * the problems of every PDT in one place instead of exporting a CSV from each device.
 *
 * Only a device with a still-valid cached credential may write into the server log
 * (assertAuthorizedDevice); anything else is refused like every other server function. The texts
 * were already cut to their limits by the browser, and the schema refuses anything longer.
 */
export const reportClientErrorFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => clientErrorInputSchema.parse(data))
  .handler(async ({ data }) => {
    const log = createLogger('client')
    try {
      await assertAuthorizedDevice(data.credentials)
    } catch (error) {
      // The check runs before the caller has proved anything, so a database failure must not
      // reach it as raw text (SQL, host): only the "not authenticated" message passes through.
      if (error instanceof Error && error.message === UNAUTHORIZED_MESSAGE) throw error
      log.error({ err: error, fn: 'reportClientErrorFn' }, 'cek perangkat gagal')
      throw new Error(withReference('Server gagal menerima laporan.', error))
    }
    log.error(
      {
        origin: data.origin,
        route: data.route,
        userAgent: data.userAgent,
        clientError: { name: data.name, message: data.message, stack: data.stack },
      },
      'error dari browser',
    )
    return { ok: true as const }
  })
