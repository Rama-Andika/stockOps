import type { StateCreator } from 'zustand'
import { localRepo } from '~/data/local-repo'
import type { LocalCredential } from '~/data/local-db'
import {
  DEFAULT_PBKDF2_ITERATIONS,
  credentialKey,
  derivePasswordHash,
  expiryFrom,
  generateSalt,
  verifyOfflineCredential,
} from '~/features/auth/offline-auth'
import { serverTransport } from '~/features/sync/transport'
import { INSECURE_CONTEXT_MESSAGE, hasWebCrypto } from '~/platform/secure-context'
import { MASTER_DATA_STALE_HOURS } from '~/core/contracts/constants'
import { CURRENT_USER_KEY, isBrowser } from '~/app/store/helpers'
import type { ActionResult, AppState, AuthState, CurrentUser } from '~/app/store/types'

const DEVICE_SECRET_ITERATIONS = DEFAULT_PBKDF2_ITERATIONS

const MASTER_STALE_MS = MASTER_DATA_STALE_HOURS * 60 * 60 * 1000

/**
 * Whether an online login should pull everything again: nothing was ever downloaded, the
 * stored timestamp is unusable, or the data is older than the stale window.
 *
 * An unparseable timestamp counts as stale on purpose — a slow full download is a far smaller
 * problem than a shift scanned against a catalogue of unknown age.
 */
function shouldFullDownload(lastPullAt: string | null, now: Date): boolean {
  if (!lastPullAt) return true
  const pulledAt = new Date(lastPullAt).getTime()
  if (!Number.isFinite(pulledAt)) return true
  return now.getTime() - pulledAt > MASTER_STALE_MS
}

export const createAuthSlice: StateCreator<AppState, [], [], AuthState> = (set, get) => {
  const persistUser = (next: CurrentUser | null) => {
    set({ user: next })
    if (isBrowser()) {
      if (next) window.localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(next))
      else window.localStorage.removeItem(CURRENT_USER_KEY)
    }
  }

  return {
    user: null,
    deviceId: null,
    credentials: [],
    sessionTtlDaysLeft: null,

    loginOnline: async (loginId, password) => {
      if (!isBrowser()) return { ok: false, message: 'Tidak tersedia.' }
      // Without WebCrypto the credential cannot be stored after the server accepts it.
      if (!hasWebCrypto()) return { ok: false, message: INSECURE_CONTEXT_MESSAGE }
      const device = await localRepo.ensureDeviceId()
      const result = await serverTransport.login({ loginId, password, deviceId: device })
      if (!result.ok) return { ok: false, message: result.message }

      const salt = generateSalt()
      const passwordHash = await derivePasswordHash(password, salt, DEVICE_SECRET_ITERATIONS)
      const now = new Date()
      const credential: LocalCredential = {
        key: credentialKey(device, result.user.userId),
        deviceId: device,
        userId: result.user.userId,
        loginId: result.user.loginId,
        fullName: result.user.fullName,
        companyId: result.user.companyId,
        salt,
        passwordHash,
        iterations: DEVICE_SECRET_ITERATIONS,
        fingerprint: result.fingerprint,
        lastOnlineLoginAt: now.toISOString(),
        expiresAt: expiryFrom(now, result.sessionTtlDays),
      }
      await localRepo.saveCredential(credential)
      // Only when the server sent the list: an older server omits it, and the device then keeps
      // whatever list it already had for this user.
      if (result.locationIds) {
        await localRepo.setUserLocations(result.user.userId, result.locationIds)
      }
      await localRepo.setMeta('userId', result.user.userId)
      persistUser({
        userId: result.user.userId,
        loginId: result.user.loginId,
        fullName: result.user.fullName,
        companyId: result.user.companyId,
      })
      await get().refresh()

      // Full download only when the local data is missing or stale. Otherwise a PO refresh is
      // enough: re-pulling 50k master items on every shift change would keep operators waiting
      // at the login screen for data that has not changed.
      if (shouldFullDownload(get().lastPullAt, new Date())) {
        const pull = await get().downloadData()
        return pull.ok
          ? { ok: true, message: 'Login berhasil. Data sudah diunduh.' }
          : { ok: true, message: `Login berhasil, tetapi unduh data gagal: ${pull.message}` }
      }

      // `skipIfFresh`: the automatic sync that this login triggers may already have downloaded the
      // list (it raises the stale flag for a user whose locations the device just learned).
      const po = await get().refreshPurchases({ skipIfFresh: true })
      return po.ok
        ? { ok: true, message: 'Login berhasil. Daftar dokumen diperbarui.' }
        : { ok: true, message: `Login berhasil, tetapi pembaruan dokumen gagal: ${po.message}` }
    },

    loginOffline: async (loginId, password) => {
      if (!isBrowser()) return { ok: false, message: 'Tidak tersedia.' }
      if (!hasWebCrypto()) return { ok: false, message: INSECURE_CONTEXT_MESSAGE }
      const device = await localRepo.ensureDeviceId()
      const credential = await localRepo.getCredential(device, loginId)
      if (!credential) {
        return { ok: false, message: 'Perangkat ini belum pernah login online dengan ID tersebut.' }
      }
      const verification = await verifyOfflineCredential(credential, password, new Date())
      if (!verification.ok) {
        if (verification.reason === 'EXPIRED') {
          return { ok: false, message: 'Sesi kedaluwarsa (7 hari). Wajib login online.' }
        }
        return { ok: false, message: 'Password salah.' }
      }
      persistUser({
        userId: credential.userId,
        loginId: credential.loginId,
        fullName: credential.fullName,
        companyId: credential.companyId,
      })
      await get().refresh()
      return { ok: true, message: 'Login offline berhasil.' }
    },

    logout: async () => {
      persistUser(null)
      // Logging out locks access, nothing more: master data, cached credentials and above all
      // unsent sessions stay on the device. Wiping them here would destroy another operator's
      // queued work on a shared PDT.
    },
  }
}
