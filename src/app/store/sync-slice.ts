import type { StateCreator } from 'zustand'
import { localRepo } from '~/data/local-repo'
import { isCredentialExpired, remainingDays } from '~/features/auth/offline-auth'
import { serverTransport } from '~/features/sync/transport'
import {
  countPendingSessions,
  pullAllData,
  refreshAccess,
  refreshPurchases,
  syncOutbox,
} from '~/features/sync/engine'
import { PURCHASES_FRESH_MS, PURCHASES_STALE_META_KEY } from '~/core/contracts/constants'
import { DIAG_EVENT } from '~/core/contracts/diag-events'
import { CURRENT_USER_KEY, isBrowser } from '~/app/store/helpers'
import type { ActionResult, AppState, CurrentUser, SyncState } from '~/app/store/types'

/** Refusals that mean the downloaded document list no longer matches the ERP. */
const REFRESH_CODES = [
  'PURCHASE_NOT_CHECKED',
  'PURCHASE_NOT_FOUND',
  'TRANSFER_NOT_FOUND',
  'TRANSFER_CLOSED',
  'TRANSFER_CHANGED',
  'TRANSFER_BLOCKED',
  'DOCUMENT_DELETED',
  'DOCUMENT_CANCELED',
]

export const createSyncSlice: StateCreator<AppState, [], [], SyncState> = (set, get) => {
  // ONE queue for everything that pushes to or replaces local data: sync() (auto-sync, Upload
  // button, finalize, retry), downloadData() and refreshPurchases(). A task starts only after the
  // previous one finished, so a download can never overwrite the receivedQty that markSynced
  // just updated (or read the server before a push committed), and the same outbox is never
  // pushed twice in parallel.
  let queue: Promise<unknown> = Promise.resolve()
  const runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task)
    // The queue itself never rejects, so one failing task cannot block the ones behind it;
    // the caller of that task still receives its rejection through `run`.
    queue = run.catch(() => undefined)
    return run
  }

  // A second call while one is queued/running joins it instead of downloading twice.
  let downloadInFlight: Promise<ActionResult> | null = null
  let refreshInFlight: Promise<ActionResult> | null = null

  /** Remembers (or forgets) that the PO list must be refreshed again; never throws. */
  const setPurchasesStale = async (stale: boolean): Promise<void> => {
    try {
      await localRepo.setMeta(PURCHASES_STALE_META_KEY, stale ? '1' : '0')
    } catch {
      // Bookkeeping must not turn a sync result into an error.
    }
  }

  /**
   * Refreshes the PO list after a sync; it never throws, so it cannot fail the sync result.
   * The `purchasesStale` flag is raised BEFORE the download and cleared only when it succeeds, so
   * a closed tab or a dead battery in the middle of the refresh still leaves a trace and the
   * next sync retries it.
   */
  const refreshPurchasesAfterSync = async (): Promise<boolean> => {
    await setPurchasesStale(true)
    try {
      await refreshPurchases(localRepo, serverTransport)
      await setPurchasesStale(false)
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Gagal memperbarui dokumen.'
      try {
        await localRepo.logEvent({
          level: 'warn',
          category: 'sync',
          event: DIAG_EVENT.REFRESH_PO_RETRY_PENDING,
          message: `Refresh dokumen gagal, akan dicoba lagi: ${reason}`,
        })
      } catch {
        // Bookkeeping must not turn a sync result into an error.
      }
      return false
    }
  }

  const runSync = async (auto: boolean): Promise<ActionResult> => {
    if (!navigator.onLine) {
      await get().refresh()
      return { ok: false, message: 'Sedang offline. Sinkronisasi dilewati.' }
    }
    set({ syncing: true })
    try {
      // Which locations may this device's users work in? Before the push on purpose: the answer
      // may raise the stale flag, which the refresh step below then acts on in this same run. A
      // failure here must never stop the push: the server enforces access anyway.
      try {
        const access = await refreshAccess(localRepo, serverTransport)
        if (access.changed) await setPurchasesStale(true)
      } catch (error) {
        try {
          await localRepo.logEvent({
            level: 'warn',
            category: 'sync',
            event: DIAG_EVENT.ACCESS_REFRESH_FAILED,
            message: `Akses lokasi gagal disegarkan: ${error instanceof Error ? error.message : 'penyebab tidak diketahui'}`,
          })
        } catch {
          // Bookkeeping must not turn a sync result into an error.
        }
      }

      const outcome = await syncOutbox(localRepo, serverTransport, {
        deviceId: (await localRepo.ensureDeviceId()) ?? undefined,
        respectAccessBackoff: auto,
      })

      // Refresh the PO list from the server when:
      // - a session was refused because its document was closed, deleted or changed, or
      // - the server answered IDEMPOTENT_REPLAY: the document already existed, so the local
      //   receivedQty was not incremented and must come from the server snapshot instead.
      const needsPurchaseRefresh = outcome.results.some(
        (result) =>
          result.code === 'IDEMPOTENT_REPLAY' ||
          (result.status === 'FAILED' && REFRESH_CODES.includes(result.code ?? '')),
      )
      // A refresh that failed after an earlier sync (flag set by refreshPurchasesAfterSync) is
      // retried here, even when nothing was pushed this time.
      const refreshStillPending = (await localRepo.getMeta(PURCHASES_STALE_META_KEY)) === '1'
      let purchaseRefreshFailed = false
      if (needsPurchaseRefresh || refreshStillPending) {
        // Right after a failed push the server is most likely unreachable, and after a revoked
        // credential the pull would be rejected: skip the download (it could hold the queue for
        // up to a minute) and just remember it for the next sync.
        const currentUser = get().user
        const currentUserRevoked = Boolean(
          currentUser && outcome.revokedUserIds.includes(currentUser.userId),
        )
        if (outcome.error || currentUserRevoked) {
          if (needsPurchaseRefresh) await setPurchasesStale(true)
        } else {
          purchaseRefreshFailed = !(await refreshPurchasesAfterSync())
        }
      }
      await get().refresh()

      const user = get().user
      if (
        outcome.revokedUserIds.length > 0 &&
        user &&
        outcome.revokedUserIds.includes(user.userId)
      ) {
        await get().logout()
        return {
          ok: false,
          message: 'Kredensial Anda berubah di sistem pusat. Silakan login online kembali.',
        }
      }
      if (outcome.error) return { ok: false, message: outcome.error }
      const refreshNote = purchaseRefreshFailed
        ? ' Daftar dokumen belum diperbarui dan akan dicoba lagi.'
        : ''
      if (outcome.attempted === 0) {
        return { ok: true, message: `Tidak ada data yang perlu dikirim.${refreshNote}` }
      }
      return {
        ok: outcome.failed === 0,
        message: `${outcome.synced} sesi tersinkron, ${outcome.failed} gagal.${refreshNote}`,
      }
    } finally {
      set({ syncing: false })
    }
  }

  return {
    online: true,
    pendingCount: 0,
    syncing: false,
    pullProgress: { running: false, kind: '', fetched: 0, total: 0 },
    lastPullAt: null,

    refresh: async () => {
      if (!isBrowser()) return
      const [pendingCount, lastPullAt, credentials, deviceId] = await Promise.all([
        countPendingSessions(localRepo),
        localRepo.getMeta('lastPullAt'),
        localRepo.listCredentials(),
        localRepo.ensureDeviceId(),
      ])

      let user: CurrentUser | null = null
      let sessionTtlDaysLeft: number | null = null
      const currentRaw = window.localStorage.getItem(CURRENT_USER_KEY)
      if (currentRaw) {
        try {
          const parsed = JSON.parse(currentRaw) as CurrentUser
          const credential = credentials.find((entry) => entry.userId === parsed.userId)
          if (credential && isCredentialExpired(credential, new Date())) {
            window.localStorage.removeItem(CURRENT_USER_KEY)
            sessionTtlDaysLeft = 0
          } else {
            user = parsed
            sessionTtlDaysLeft = credential ? remainingDays(credential, new Date()) : null
          }
        } catch {
          window.localStorage.removeItem(CURRENT_USER_KEY)
        }
      }

      set({ pendingCount, lastPullAt, credentials, deviceId, user, sessionTtlDaysLeft })
    },

    downloadData: () => {
      if (!isBrowser()) return Promise.resolve({ ok: false, message: 'Tidak tersedia.' })
      if (downloadInFlight) return downloadInFlight
      // Shown at once, so the button is disabled even while this waits behind a running sync.
      set({ pullProgress: { running: true, kind: '', fetched: 0, total: 0 } })
      const run = runExclusive(async (): Promise<ActionResult> => {
        try {
          await pullAllData(localRepo, serverTransport, {
            onProgress: (event) => {
              set({
                pullProgress: {
                  running: true,
                  kind: event.kind,
                  fetched: event.fetched,
                  total: event.total,
                },
              })
            },
          })
          await get().refresh()
          return { ok: true, message: 'Data master, PO & transfer berhasil diunduh.' }
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : 'Unduh data gagal.',
          }
        } finally {
          // Clear the in-flight marker FIRST: if a store subscriber throws inside set(), a stale
          // promise must not stay behind and answer every later downloadData() call.
          downloadInFlight = null
          set((state) => ({ pullProgress: { ...state.pullProgress, running: false } }))
        }
      })
      downloadInFlight = run
      return run
    },

    sync: (options) => {
      if (!isBrowser()) return Promise.resolve({ ok: false, message: 'Tidak tersedia.' })
      return runExclusive(() => runSync(options?.auto === true))
    },

    refreshPurchases: (options) => {
      if (!isBrowser()) return Promise.resolve({ ok: false, message: 'Tidak tersedia.' })
      if (!navigator.onLine) return Promise.resolve({ ok: false, message: 'Sedang offline.' })
      if (refreshInFlight) return refreshInFlight
      const skipIfFresh = options?.skipIfFresh === true
      const run = runExclusive(async (): Promise<ActionResult> => {
        try {
          // The check runs inside the queue, after whatever was ahead of it (typically the sync a
          // login triggers) has finished, which is the moment "fresh" can be answered honestly.
          if (skipIfFresh && (await localRepo.isPurchaseListFresh(PURCHASES_FRESH_MS))) {
            return { ok: true, message: 'Daftar dokumen sudah diperbarui.' }
          }
          const result = await refreshPurchases(localRepo, serverTransport)
          await get().refresh()
          if (result.removedCount > 0) {
            return {
              ok: true,
              message: `${result.removedCount} PO dihapus dari daftar (ditutup atau di luar akses lokasimu). ${result.purchases} PO aktif, ${result.transfers} transfer masuk.`,
            }
          }
          return {
            ok: true,
            message: `Daftar dokumen disegarkan. ${result.purchases} PO aktif (CHECKED), ${result.transfers} transfer masuk.`,
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Gagal memperbarui dokumen.'
          // The manual button's own failure path. Without this, the only refresh failure with a
          // trace would be the automatic one after a sync — and "saya sudah tekan Refresh Dokumen tapi
          // PO-nya tidak berubah" would stay unanswerable.
          try {
            await localRepo.logEvent({
              level: 'warn',
              category: 'pull',
              event: DIAG_EVENT.REFRESH_PO_FAILED,
              message: `Refresh dokumen gagal: ${reason}`,
            })
          } catch {
            // Bookkeeping must not turn a refresh result into something else.
          }
          return { ok: false, message: reason }
        } finally {
          // A call that may skip is never registered as in flight (see below), so it must not
          // clear the marker of a real refresh that was registered after it.
          if (!skipIfFresh) refreshInFlight = null
        }
      })
      // Not registered when it may skip: a manual refresh joining it would be skipped too.
      if (!skipIfFresh) refreshInFlight = run
      return run
    },
  }
}
