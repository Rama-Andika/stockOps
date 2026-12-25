import { Wifi, WifiOff } from 'lucide-react'
import { useAppStore } from '~/app/store/app-store'
import { ThemeToggle } from '~/app/theme-toggle'
import { UpdateBanner } from '~/app/update-banner'
import { SyncStatus, useSendStatus } from '~/features/sync/sync-status'

export function TopBar() {
  const online = useAppStore((state) => state.online)
  // The app bar's status row is shared. `SyncStatus` renders nothing while it is quiet, and only
  // then may the update banner take the row — see the comment on `useSendStatus`. The decision
  // lives here, in the component that owns the layout, so that `UpdateBanner` stays a component a
  // test can render on its own.
  const { quiet } = useSendStatus()
  const user = useAppStore((state) => state.user)

  return (
    <header className="border-b border-line bg-chrome/95 backdrop-blur">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <span className="shrink-0 text-lg font-black tracking-tight text-brand-bright">
          StockOps
        </span>
        <div className="flex min-w-0 items-center gap-2">
          {user ? (
            <span className="hidden truncate text-sm text-fg-muted sm:inline">{user.fullName}</span>
          ) : null}
          {/* Icon only, so the name and the shape both have to carry it: colour alone would not. */}
          <span
            role="img"
            aria-label={online ? 'Online' : 'Offline'}
            title={online ? 'Online' : 'Offline'}
            className="flex h-7 w-7 shrink-0 items-center justify-center"
          >
            {online ? (
              <Wifi className="h-5 w-5 text-ok-bright" aria-hidden="true" />
            ) : (
              <WifiOff className="h-5 w-5 text-danger-soft" aria-hidden="true" />
            )}
          </span>
          <ThemeToggle />
        </div>
      </div>
      {quiet ? <UpdateBanner /> : null}
      <SyncStatus />
    </header>
  )
}
