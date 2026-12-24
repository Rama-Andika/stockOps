import { TRANSFER_NOTE_MAX_LENGTH } from '~/core/contracts/constants'
import { formatQty } from '~/core/format'
import type { ItemDiff } from '~/core/transfer/quantities'
import { Card, inputClass } from '~/ui/primitives'

/**
 * What differs between the transfer document and the count, and which documents sending will
 * create. It is the operator's last chance to recount: those documents are written at once.
 */
export function TransferDiffCard({
  diffs,
  removedItemIds,
  itemName,
  unitName,
  fromName,
  note,
  onNoteChange,
  confirmed,
  onConfirmedChange,
}: {
  /** One entry per item on the document, including the ones without a difference. */
  diffs: readonly ItemDiff[]
  /** Counted items the admin has since taken off the document. Sending waits until they are gone. */
  removedItemIds: readonly string[]
  itemName: (itemMasterId: string) => string
  unitName: (itemMasterId: string) => string
  fromName: string
  /** The text to start with; the field keeps what is typed itself, so typing renders nothing. */
  note: string
  onNoteChange: (value: string) => void
  /** Ticked: the operator has counted the differences again. Sending waits for it. */
  confirmed: boolean
  onConfirmedChange: (confirmed: boolean) => void
}) {
  if (removedItemIds.length > 0) {
    return (
      <Card title="Barang di luar dokumen">
        <div role="alert" className="rounded-lg border border-warn bg-warn-wash/40 p-3 text-sm">
          <p className="text-fg-soft">
            Sudah tidak ada di dokumen. Hapus barisnya di tab Item, lalu kirim:
          </p>
          <ul>
            {removedItemIds.map((id) => (
              <li key={id} className="font-semibold text-fg">
                {itemName(id)}
              </li>
            ))}
          </ul>
        </div>
      </Card>
    )
  }

  const different = diffs.filter((diff) => diff.short > 0 || diff.excess > 0)
  if (different.length === 0) {
    return (
      <Card title="Selisih dengan dokumen">
        <p className="text-sm text-fg-muted">
          Sama dengan yang dikirim. Tidak ada dokumen tambahan.
        </p>
      </Card>
    )
  }

  // Nothing counted at all: the tick then says that nothing arrived, and a reason is required.
  const nothing = diffs.every((diff) => diff.scanned === 0)

  return (
    <Card title={`Selisih dengan dokumen (${different.length} item)`}>
      <ul className="flex flex-col divide-y divide-line-soft">
        {different.map((diff) => (
          <li key={diff.itemMasterId} className="py-2 first:pt-0">
            <p className="font-semibold text-fg">{itemName(diff.itemMasterId)}</p>
            <p className="text-sm tabular-nums text-fg-subtle">
              Dikirim {formatQty(diff.sent)} {unitName(diff.itemMasterId)} · discan{' '}
              {formatQty(diff.scanned)}
            </p>
            <p className="text-sm font-semibold tabular-nums text-warn-text">
              {diff.short > 0
                ? `Kurang ${formatQty(diff.short)}`
                : `Lebih ${formatQty(diff.excess)}`}{' '}
              {unitName(diff.itemMasterId)}
            </p>
          </li>
        ))}
      </ul>

      <div role="alert" className="mt-2 rounded-lg border border-warn bg-warn-wash/40 p-3 text-sm">
        {different.some((diff) => diff.short > 0) ? (
          <p className="text-fg-soft">
            Kurang: dibuat dokumen retur (IN TRANSIT) kembali ke {fromName}. Admin menyelesaikannya
            di ERP.
          </p>
        ) : null}
        {different.some((diff) => diff.excess > 0) ? (
          <p className="text-fg-soft">
            Lebih: dibuat dokumen transfer tambahan (APPROVED) dari {fromName}.
          </p>
        ) : null}
      </div>

      <label
        htmlFor="transfer-note"
        className="mt-3 mb-1 block text-sm font-semibold text-fg-muted"
      >
        {nothing ? 'Alasan (wajib)' : 'Catatan untuk dokumen selisih (opsional)'}
      </label>
      <textarea
        id="transfer-note"
        className={`${inputClass} w-full border-line-strong`}
        rows={2}
        maxLength={TRANSFER_NOTE_MAX_LENGTH}
        defaultValue={note}
        onChange={(event) => onNoteChange(event.target.value)}
      />

      <label
        htmlFor="transfer-confirm"
        className="touch-target mt-2 flex items-center gap-3 text-sm font-semibold text-fg"
      >
        <input
          id="transfer-confirm"
          type="checkbox"
          className="size-6 shrink-0"
          checked={confirmed}
          onChange={(event) => onConfirmedChange(event.target.checked)}
        />
        {nothing
          ? 'Tidak ada barang diterima, kembalikan seluruh dokumen.'
          : 'Saya sudah menghitung ulang, selisih di atas benar.'}
      </label>
    </Card>
  )
}
