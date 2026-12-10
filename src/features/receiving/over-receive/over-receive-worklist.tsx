import { useEffect, useState } from 'react'
import { AppBar } from '~/app/app-bar'
import { useAppStore } from '~/app/store/app-store'
import { Card, EmptyState, Loading } from '~/ui/primitives'
import { formatQty } from '~/core/format'
import { localRepo } from '~/data/local-repo'
import { serverAdminTransport } from '~/features/sync/admin-transport'
import type { OverReceiveWorklistRow } from '~/core/contracts/schemas'

export function OverReceiveWorklist() {
  const [rows, setRows] = useState<OverReceiveWorklistRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const userId = useAppStore((state) => state.user?.userId)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const cached = await localRepo.listCredentialFingerprints()
        // Only the signed-in operator's own: the server shows the locations of whoever is sent,
        // and a shared PDT also holds the colleagues' credentials.
        const credentials = cached.filter((credential) => credential.userId === userId)
        const data = await serverAdminTransport.overReceiveWorklist({
          limit: 50,
          credentials,
        })
        if (!cancelled) setRows(data)
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : 'Gagal memuat data.')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [userId])

  if (error) {
    return (
      <Card title="Kelebihan terima">
        <EmptyState>{error}</EmptyState>
      </Card>
    )
  }
  if (!rows) return <Loading label="Memuat daftar kelebihan terima…" />

  return (
    <div className="flex flex-col gap-3">
      <AppBar title="Kelebihan terima" backTo="/sessions" backLabel="Kembali ke daftar sesi" />
      <Card>
        <p className="text-sm text-fg-subtle">
          Daftar ini dibaca langsung dari server dan butuh koneksi. Hanya untuk melihat; persetujuan
          dilakukan di website admin.
        </p>
      </Card>
      {rows.length === 0 ? (
        <Card>
          <EmptyState>Tidak ada kelebihan terima yang menunggu.</EmptyState>
        </Card>
      ) : null}
      {rows.map((row) => (
        <Card key={row.receiveItemId}>
          <p className="font-semibold text-fg">{row.itemName}</p>
          <p className="text-sm text-fg-subtle">
            {row.purchaseNumber ?? row.purchaseId} · {row.vendorName}
          </p>
          <p className="mt-2 text-sm tabular-nums text-fg-muted">
            {formatQty(row.newTotal)} dari {formatQty(row.orderedQty)} ·{' '}
            <span className="font-semibold text-warn-text">+{formatQty(row.excess)} lebih</span>
          </p>
          <p className="mt-1 text-xs tabular-nums text-fg-subtle">Dokumen {row.number ?? '-'}</p>
        </Card>
      ))}
    </div>
  )
}
