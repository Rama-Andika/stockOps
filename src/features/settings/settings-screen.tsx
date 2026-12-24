import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { localRepo } from '~/data/local-repo'
import { useAppStore } from '~/app/store/app-store'
import { useLive } from '~/data/use-live'
import { ConfirmButton } from '~/ui/confirm-button'
import { Badge, Button, Card } from '~/ui/primitives'
import { SettingRow } from '~/ui/setting-row'
import { useSendStatus } from '~/features/sync/sync-status'
import { toast } from '~/platform/toast'
import { loadPreferences, savePreferences, type Preferences } from '~/platform/preferences'
import { getServerTheme, getTheme, setTheme, subscribeTheme } from '~/platform/theme'
import { playFeedback } from '~/platform/feedback'
import { formatDateTime, formatRelativeDateTime } from '~/core/format'
import { formatAppVersion } from '~/app/app-version'
import { checkForUpdate } from '~/app/pwa'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  Download,
  HardDrive,
  Info,
  Keyboard,
  KeyboardOff,
  ListChecks,
  Play,
  RefreshCw,
  ShieldCheck,
  Stethoscope,
  Sun,
  SunMoon,
  Vibrate,
  Volume2,
  VolumeX,
} from 'lucide-react'

function CardTitle({
  icon: Icon,
  title,
}: {
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>
  title: string
}) {
  return (
    <div className="flex items-center gap-2">
      <Icon className="h-5 w-5 text-brand-bright" aria-hidden="true" />
      <span>{title}</span>
    </div>
  )
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(1)} ${units[index]}`
}

export function SettingsScreen() {
  const online = useAppStore((state) => state.online)
  const downloadData = useAppStore((state) => state.downloadData)
  const pullProgress = useAppStore((state) => state.pullProgress)
  const lastPullAt = useAppStore((state) => state.lastPullAt)
  const refreshPurchases = useAppStore((state) => state.refreshPurchases)
  const logout = useAppStore((state) => state.logout)
  const user = useAppStore((state) => state.user)
  const sessionTtlDaysLeft = useAppStore((state) => state.sessionTtlDaysLeft)
  const refresh = useAppStore((state) => state.refresh)
  const deviceId = useAppStore((state) => state.deviceId)
  const now = new Date()

  const [usage, setUsage] = useState<{ usage: number; quota: number } | null>(null)
  const [preferences, setPreferences] = useState<Preferences>(() => loadPreferences())
  /**
   * The theme is read from the singleton, NOT from `preferences` above, and that asymmetry is
   * load-bearing: the same switch also lives in the app bar (src/app/theme-toggle.tsx),
   * which renders while this screen is open. `preferences` is read once at mount and never
   * resynced, so a theme changed from up there would leave this row showing the opposite of what
   * the screen plainly looks like — and then the next flip of ANY other preference would write
   * that stale theme back to localStorage through `updatePreferences`, so the operator's choice
   * would silently revert on the next app start. See the base of `next` in `updatePreferences`,
   * which closes the same hole from the other side.
   */
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getServerTheme)
  const [copied, setCopied] = useState(false)
  const updateReady = useAppStore((state) => state.updateReady)
  const clearUpdateSnooze = useAppStore((state) => state.clearUpdateSnooze)
  // Read for ONE reason: the app bar gives this row to `SyncStatus` whenever it has something to
  // say, so when it is not quiet the update banner is not on screen and the toast below must not
  // claim otherwise. Same single definition `TopBar` uses — never a second copy of the condition.
  const { quiet } = useSendStatus()

  const counts = useLive(() => localRepo.masterCounts(), [], {})
  const sessionCount = useLive(() => localRepo.db.sessions.count(), [], 0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `counts` is the trigger to read the storage estimate again
  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return
      const estimate = await navigator.storage.estimate()
      if (!cancelled) {
        setUsage({ usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [counts])

  const handleDownload = async () => {
    const result = await downloadData()
    toast(result.ok ? 'success' : 'danger', result.message)
  }

  const handleRefreshPo = async () => {
    const result = await refreshPurchases()
    toast(result.ok ? 'success' : 'danger', result.message)
  }

  const handleCleanup = async () => {
    try {
      const removed = await localRepo.deleteSyncedSessions()
      await refresh()
      toast('info', `${removed} sesi tersinkron dibersihkan. Data master dipertahankan.`)
    } catch {
      toast('danger', 'Sesi tersinkron gagal dibersihkan. Coba lagi.')
    }
  }

  const handleCheckUpdate = async () => {
    // Asking for a check IS asking to see the offer, so an active "Nanti" is cancelled here.
    // Without it the toast below would point at a banner that is still snoozed and invisible.
    clearUpdateSnooze()
    await checkForUpdate()
    // Deliberately not a verdict. `registration.update()` resolves when the CHECK is done, which
    // can be before a new worker has finished installing, so "ada / tidak ada versi baru" would
    // sometimes be a lie. `updateReady` here is this render's value and is used only to say where
    // to look.
    //
    // The `quiet` branch is the part that is easy to get wrong, and it was wrong once: the app bar
    // gives its one row to `SyncStatus` whenever the outbox is not empty, so pointing at a
    // "Muat ulang" button up there is false exactly when the operator has unsent documents — which
    // is the normal state at the end of a shift. Then the honest instruction is what to do FIRST.
    toast(
      'info',
      !updateReady
        ? 'Pemeriksaan dikirim.'
        : quiet
          ? 'Versi baru sudah siap. Tombol "Muat ulang" ada di bagian atas layar.'
          : 'Versi baru sudah siap. Kirim dulu dokumen yang belum terkirim — tawaran muat ulang muncul di bagian atas layar setelah antrean kosong.',
    )
  }

  /**
   * Plays the three signals in the order the operator meets them, spaced far enough apart to be
   * counted by ear (the longest one runs 400 ms).
   *
   * The timers are cancelled on unmount, and NOT because of a React warning — `playFeedback`
   * touches no React state, so nothing leaks and nothing would be logged. It is the sound itself
   * that has to be cancelled: leaving this screen mid-sequence and opening a scan session would
   * play the 400 ms failure buzz inside the cockpit with no card on screen, which is exactly the
   * signal that means "nothing was recorded" — and the operator has no way to tell it apart from
   * a real rejected scan.
   */
  const feedbackTestTimers = useRef<number[]>([])

  useEffect(
    () => () => {
      for (const id of feedbackTestTimers.current) window.clearTimeout(id)
      feedbackTestTimers.current = []
    },
    [],
  )

  const handleTestFeedback = () => {
    if (!preferences.feedbackBeep && !preferences.feedbackVibrate) {
      toast('warn', 'Bunyi dan getar sedang dimatikan — nyalakan salah satunya dulu.')
      return
    }
    // A second press restarts the sequence instead of overlapping with the one still running.
    for (const id of feedbackTestTimers.current) window.clearTimeout(id)
    feedbackTestTimers.current = []

    playFeedback('success')
    feedbackTestTimers.current.push(
      window.setTimeout(() => playFeedback('over'), 900),
      window.setTimeout(() => playFeedback('danger'), 2000),
    )
    toast('info', 'Memutar: berhasil → kelebihan terima → gagal.')
  }

  const handleCopyDeviceId = async () => {
    if (!deviceId) return
    try {
      await navigator.clipboard.writeText(deviceId)
      setCopied(true)
      toast('success', 'ID Perangkat berhasil disalin.')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast('warn', `ID Perangkat: ${deviceId}`)
    }
  }

  const updatePreferences = (patch: Partial<Preferences>) => {
    // `theme: getTheme()` sits between the spread and the patch on purpose, and removing it
    // reintroduces a bug that costs the operator their theme. `preferences` is a mount-time
    // snapshot, so after the app-bar button has flipped the theme it still holds the OLD value —
    // and this very line is what would persist it. A patch for some unrelated preference (say
    // "Bunyi Scanner") carries no `theme` key, so `setTheme` below would not fire either: the
    // document would stay light while storage went back to dark, and the next app start would
    // read dark. Taking the theme from the singleton instead means only an explicit
    // `patch.theme` can ever change it. `...patch` must stay LAST so that an explicit one wins.
    const next = { ...preferences, theme: getTheme(), ...patch }
    setPreferences(next)
    savePreferences(next)
    // The theme is applied through the singleton in src/platform/theme.ts, not here: that is what
    // notifies the SAME switch in the app bar, which is not in this subtree and would otherwise
    // keep showing the old face. `setTheme` persists it as well; the `savePreferences` call above
    // already wrote the identical value, and writing it twice is harmless.
    if (patch.theme) setTheme(patch.theme)

    // Berikan feedback langsung saat mengaktifkan preferensi suara / getar
    if (patch.feedbackBeep === true) {
      playFeedback('success')
    }
    if (patch.feedbackVibrate === true) {
      playFeedback('success')
    }
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* 1. Akun & Sesi Operator */}
      <Card>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-wash text-base font-bold text-brand-bright">
                {user?.fullName?.charAt(0)?.toUpperCase() ?? 'U'}
              </div>
              <div className="min-w-0">
                <p className="truncate text-base font-bold text-fg">
                  {user?.fullName ?? 'Operator'}
                </p>
                <p className="truncate text-sm text-fg-subtle">ID: {user?.loginId ?? '-'}</p>
              </div>
            </div>

            {sessionTtlDaysLeft !== null ? (
              <Badge tone={sessionTtlDaysLeft <= 2 ? 'warn' : 'success'}>
                Sesi: {sessionTtlDaysLeft} hari
              </Badge>
            ) : null}
          </div>

          {deviceId ? (
            <button
              type="button"
              onClick={() => void handleCopyDeviceId()}
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-line-soft bg-surface/40 px-3 py-2 text-left text-xs text-fg-subtle transition hover:border-line-hover hover:text-fg"
              title="Klik untuk menyalin Device ID"
            >
              <span className="shrink-0">ID Perangkat</span>
              <span className="flex min-w-0 items-center gap-1.5 font-mono text-fg-muted">
                <span className="truncate">{deviceId}</span>
                {copied ? (
                  <Check className="h-4 w-4 shrink-0 text-ok-bright" aria-hidden="true" />
                ) : (
                  <Copy className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
              </span>
            </button>
          ) : null}

          <div className="border-t border-line-soft pt-3">
            <ConfirmButton
              tone="danger"
              className="w-full"
              label="Logout"
              confirmLabel="Tahan terus untuk keluar…"
              onConfirm={() => void logout()}
            />
            <p className="mt-1.5 text-center text-xs text-fg-subtle">
              Data sesi dan pekerjaan offline tetap tersimpan di perangkat setelah logout.
            </p>
          </div>
        </div>
      </Card>

      {/* 2. Sinkronisasi Data */}
      <Card title={<CardTitle icon={Database} title="Sinkronisasi Data" />}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line-soft bg-surface/40 px-3 py-2 text-xs text-fg-subtle">
            <div className="flex min-w-0 items-center gap-1.5">
              <Clock className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
              <span className="truncate">
                {lastPullAt
                  ? `Terakhir diunduh: ${formatRelativeDateTime(lastPullAt, now)}`
                  : 'Belum pernah diunduh'}
              </span>
            </div>
            {lastPullAt ? (
              <span className="hidden shrink-0 font-mono text-[11px] text-fg-muted sm:inline">
                {formatDateTime(lastPullAt)}
              </span>
            ) : null}
          </div>

          {pullProgress.running ? (
            <div className="rounded-xl border border-info bg-info-wash/40 p-3">
              <div className="flex items-center justify-between gap-2 text-sm font-semibold text-info-text">
                <span className="flex items-center gap-1.5">
                  <RefreshCw className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                  Mengunduh: {pullProgress.kind}
                </span>
                <span className="font-mono tabular-nums">
                  {pullProgress.fetched}
                  {pullProgress.total ? ` / ${pullProgress.total}` : ''}
                </span>
              </div>
              {pullProgress.total ? (
                <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-control">
                  <div
                    className="h-full bg-brand transition-all duration-200"
                    style={{
                      width: `${Math.min(100, Math.round((pullProgress.fetched / pullProgress.total) * 100))}%`,
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <Button
                variant="secondary"
                className="flex w-full items-center justify-center gap-2"
                disabled={!online || pullProgress.running}
                onClick={() => void handleRefreshPo()}
              >
                <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Refresh Dokumen</span>
              </Button>
              <p className="px-1 text-xs text-fg-subtle">
                Perbarui daftar PO dan transfer dari server tanpa mengunduh ulang master barang.
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <Button
                variant="primary"
                className="flex w-full items-center justify-center gap-2"
                disabled={!online || pullProgress.running}
                onClick={() => void handleDownload()}
              >
                <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{pullProgress.running ? 'Sedang Mengunduh…' : 'Unduh Ulang Semua Data'}</span>
              </Button>
              <p className="px-1 text-xs text-fg-subtle">
                Unduh penuh seluruh data barang, barcode, unit, vendor, PO, dan transfer untuk
                kesiapan kerja offline.
              </p>
            </div>

            <div className="flex flex-col gap-1 border-t border-line-soft pt-3">
              <ConfirmButton
                tone="danger"
                className="w-full"
                label="Bersihkan Sesi Tersinkron"
                confirmLabel="Tahan terus… data akan dibersihkan"
                onConfirm={() => void handleCleanup()}
              />
              <p className="px-1 text-xs text-fg-subtle">
                Hapus dokumen sesi yang sudah tersinkron untuk mengosongkan memori. Data master
                tetap aman.
              </p>
            </div>
          </div>
        </div>
      </Card>

      {/* 3. Tampilan & Umpan Balik */}
      <Card title={<CardTitle icon={SunMoon} title="Tampilan &amp; Umpan Balik" />}>
        <div className="flex flex-col gap-2.5">
          <SettingRow
            icon={Sun}
            title="Tema Terang"
            description="Latar terang untuk area gudang yang terang. Dapat diganti cepat dari ikon di bagian atas."
            checked={theme === 'light'}
            onChange={(checked) => updatePreferences({ theme: checked ? 'light' : 'dark' })}
          />

          <SettingRow
            icon={preferences.feedbackBeep ? Volume2 : VolumeX}
            title="Bunyi Scanner"
            description="Konfirmasi suara beep saat barcode berhasil discan atau terjadi kesalahan."
            checked={preferences.feedbackBeep}
            onChange={(checked) => updatePreferences({ feedbackBeep: checked })}
          />

          <SettingRow
            icon={Vibrate}
            title="Getar Scanner"
            description="Umpan balik haptic getaran pada genggaman perangkat PDT saat pemindaian."
            checked={preferences.feedbackVibrate}
            onChange={(checked) => updatePreferences({ feedbackVibrate: checked })}
          />

          <div className="flex flex-col gap-1 border-t border-line-soft pt-3">
            <Button
              variant="secondary"
              className="flex w-full items-center justify-center gap-2"
              onClick={handleTestFeedback}
            >
              <Play className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Putar Ketiga Nada</span>
            </Button>
            <p className="px-1 text-xs text-fg-subtle">
              Putar nada berhasil (1× bip), lebih (2× bip), dan gagal (1× panjang) untuk memeriksa
              speaker tanpa men-scan barang.
            </p>
          </div>
        </div>
      </Card>

      {/* 4. Cara Input Barang */}
      <Card title={<CardTitle icon={ListChecks} title="Cara Input Barang" />}>
        <div className="flex flex-col gap-2.5">
          <SettingRow
            icon={ListChecks}
            title="Pilih Item dari Daftar"
            description="Izinkan menambah item tanpa scan, dipilih langsung dari daftar item dokumen (PO atau transfer). Untuk barang tanpa barcode atau label rusak."
            checked={preferences.manualPick}
            onChange={(checked) => updatePreferences({ manualPick: checked })}
          />

          <SettingRow
            icon={preferences.hideScanKeyboard ? KeyboardOff : Keyboard}
            title="Sembunyikan Keyboard Layar saat Scan"
            description="Keyboard layar tidak muncul di kolom barcode dan kolom qty pada layar scan."
            checked={preferences.hideScanKeyboard}
            onChange={(checked) => updatePreferences({ hideScanKeyboard: checked })}
          />
        </div>
      </Card>

      {/* 5. Ringkasan Data Lokal */}
      <Card title={<CardTitle icon={HardDrive} title="Ringkasan Data Lokal" />}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            ['PO Aktif', counts.purchases ?? 0],
            ['Master Barang', counts.items ?? 0],
            ['Sesi Tersimpan', sessionCount],
            ['Penyimpanan', formatBytes(usage?.usage)],
          ].map(([label, value]) => (
            <div
              key={String(label)}
              className="rounded-xl border border-line-soft bg-surface/40 p-3"
            >
              <p className="text-xs text-fg-subtle">{label}</p>
              <p className="mt-1 text-xl font-bold tabular-nums text-fg">{value}</p>
            </div>
          ))}
        </div>
      </Card>

      {/* 6. Info & Diagnostik (Tim IT) */}
      <details className="group rounded-xl border border-line bg-surface/60 p-3 transition">
        <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-lg font-bold text-fg">
          <CardTitle icon={Info} title="Info" />
          <ChevronDown
            className="h-5 w-5 text-fg-subtle transition-transform duration-200 group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>

        <div className="mt-3 flex flex-col gap-3 border-t border-line-soft pt-3">
          {/* The only door to /diagnostics. It sits inside this collapsed "Info" block on
              purpose: the IT team is talked through it over the phone ("Pengaturan → Info →
              Diagnostik"), while an operator scanning all day never trips over it. A hidden
              gesture was considered and rejected — it cannot be given over a phone call. */}
          <Link
            to="/diagnostics"
            className="touch-target flex items-center justify-between gap-3 rounded-xl border border-line bg-surface/40 p-3 transition hover:border-line-hover hover:bg-surface/80"
          >
            <span className="flex min-w-0 items-center gap-3">
              <Stethoscope className="h-5 w-5 shrink-0 text-brand-bright" aria-hidden="true" />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-fg">Diagnostik &amp; Log</span>
                <span className="block text-xs text-fg-subtle">
                  Riwayat sinkronisasi, antrean dokumen, dan ekspor CSV untuk tim IT.
                </span>
              </span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-fg-subtle" aria-hidden="true" />
          </Link>
          <div>
            <p className="mb-1.5 text-sm font-semibold text-fg-muted">
              Rincian Master Database Lokal
            </p>
            <div className="grid grid-cols-2 gap-2 text-xs">
              {[
                ['PO', counts.purchases ?? 0],
                ['Item PO', counts.purchaseItems ?? 0],
                ['Master Barang', counts.items ?? 0],
                ['Satuan (UOM)', counts.units ?? 0],
                ['Vendor', counts.vendors ?? 0],
                ['Konversi Satuan', counts.vendorItems ?? 0],
              ].map(([label, value]) => (
                <div
                  key={String(label)}
                  className="flex items-center justify-between rounded-lg border border-line-soft bg-surface/30 px-2.5 py-2 text-fg-muted"
                >
                  <span>{label}</span>
                  <span className="font-bold tabular-nums text-fg">{value}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </details>

      {/* 7. Versi Aplikasi */}
      <Card title={<CardTitle icon={ShieldCheck} title="Versi Aplikasi" />}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line-soft bg-surface/40 px-3 py-2">
            <span className="text-xs text-fg-subtle">Versi terpasang</span>
            <span className="font-mono text-sm font-bold tabular-nums text-fg">
              {formatAppVersion()}
            </span>
          </div>
          <Button
            variant="secondary"
            className="flex w-full items-center justify-center gap-2"
            disabled={!online}
            onClick={() => void handleCheckUpdate()}
          >
            <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Cek Pembaruan</span>
          </Button>
        </div>
      </Card>
    </div>
  )
}
