import { useEffect, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { localRepo } from '~/data/local-repo'
import { isBrowser } from '~/app/store/helpers'
import { AppStoreContext, createAppStore } from '~/app/store/app-store'
import type { AppStoreApi } from '~/app/store/types'

export function AppStoreProvider({
  children,
  store,
}: {
  children: ReactNode
  store?: AppStoreApi
}) {
  const [fallback] = useState(() => createAppStore())
  const resolved = store ?? fallback

  const refresh = useStore(resolved, (state) => state.refresh)
  const online = useStore(resolved, (state) => state.online)
  // Primitive on purpose: refresh() re-creates the user object on every call, and an
  // object dependency would re-trigger the auto-sync effect after every sync (endless loop).
  const userId = useStore(resolved, (state) => state.user?.userId ?? null)
  const sync = useStore(resolved, (state) => state.sync)

  // Initialize on mount + monitor online/offline status.
  useEffect(() => {
    if (!isBrowser()) {
      resolved.setState({ ready: true })
      return
    }
    void (async () => {
      await localRepo.resetStaleSyncingSessions()
      await refresh()
      resolved.setState({ ready: true })
    })()
    const updateOnline = () => resolved.setState({ online: navigator.onLine })
    updateOnline()
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    return () => {
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
    }
  }, [resolved, refresh])

  // Sync by itself the moment a connection comes back, or when someone logs in. It always runs, not
  // only when work is queued: every sync also asks the server which locations this device's users
  // may work in, and that has to reach a device that has nothing to send. The `auto` flag keeps
  // sessions that the server refused for location access waiting out their pause.
  useEffect(() => {
    if (!isBrowser() || !online || !userId) return
    void sync({ auto: true })
  }, [online, userId, sync])

  return <AppStoreContext.Provider value={resolved}>{children}</AppStoreContext.Provider>
}
