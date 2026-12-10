import { ConfirmButton } from '~/ui/confirm-button'

/** A destructive button that must be held, with the sentence that says so. */
export function HoldDeleteAction({
  label,
  confirmLabel,
  onConfirm,
  className = '',
}: {
  label: string
  confirmLabel: string
  onConfirm: () => void
  className?: string
}) {
  return (
    <div className={`flex flex-col gap-1.5 ${className}`.trim()}>
      <ConfirmButton
        tone="danger"
        className="w-full"
        label={label}
        confirmLabel={confirmLabel}
        onConfirm={onConfirm}
      />
      <p className="text-center text-xs text-fg-subtle">
        Tombol merah perlu ditahan 1,5 detik supaya tidak tersenggol.
      </p>
    </div>
  )
}
