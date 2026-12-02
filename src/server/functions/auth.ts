import { createServerFn } from '@tanstack/react-start'
import { checkCredentialsInputSchema, loginInputSchema } from '~/core/contracts/schemas'
import { createLogger } from '~/server/logging/logger'
import { withReference } from '~/server/logging/public-error'
import { checkCredentialRevocations, loginOnline } from '~/server/services/auth-service'

/**
 * Online login. Required the first time a user signs in on a device, because it is the only
 * moment the server can hand out the password fingerprint the device then caches for offline
 * logins. `checkCredentialsFn` is the other half: at every sync the device asks whether any
 * of its cached credentials has been revoked in the meantime.
 */
export const loginOnlineFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => loginInputSchema.parse(data))
  .handler(async ({ data }) => loginOnline(data))

export const checkCredentialsFn = createServerFn({ method: 'POST' })
  .validator((data: unknown) => checkCredentialsInputSchema.parse(data))
  .handler(async ({ data }) => {
    try {
      return { revoked: await checkCredentialRevocations(data.credentials) }
    } catch (error) {
      // Internal details (SQL, host) stay in the server log only.
      createLogger('auth').error({ err: error, fn: 'checkCredentialsFn' }, 'cek kredensial gagal')
      throw new Error(
        withReference('Server gagal memeriksa kredensial. Coba lagi beberapa saat lagi.', error),
      )
    }
  })
