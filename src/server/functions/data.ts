import { createServerFn } from '@tanstack/react-start'
import { pullInputSchema } from '~/core/contracts/schemas'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { pullForDevice } from '~/server/services/pull-service'

/**
 * Chunked download of master data and receivable POs, used both for the full first pull and
 * for refreshing the PO list later. Chunked because a first pull is around 50k items.
 *
 * Sent POs are limited to the union of locations of the device's still-valid cached users; the
 * device narrows per user.
 *
 * Reads ERP data, so it demands a still-valid cached credential (checked inside pullForDevice).
 * Any new server function that touches ERP data has to do the same.
 */
export const pullDataFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => pullInputSchema.parse(data))
  .handler(async ({ data }) => {
    try {
      return await pullForDevice(data)
    } catch (error) {
      // The "not authenticated" message is meant for the user; anything else is
      // internal (SQL, host) and stays in the server log only.
      if (error instanceof Error && error.message === UNAUTHORIZED_MESSAGE) throw error
      createLogger('pull').error({ err: error, kind: data.kind }, 'unduh data gagal')
      throw new Error(
        withReference('Server gagal menyiapkan data. Coba lagi beberapa saat lagi.', error),
      )
    }
  })
