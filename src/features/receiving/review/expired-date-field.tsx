import { CalendarDays } from 'lucide-react'
import { type KeyboardEvent, useRef } from 'react'
import { inputClass } from '~/ui/primitives'

/** The id of the text input of one line; the review screen uses it to move focus to a bad row. */
export function expiredDateFieldId(lineId: string): string {
  return `ed-${lineId}`
}

/**
 * Backspace right after a slash would delete only the slash, which the mask puts straight back
 * while the cursor jumps to the end. Moving the cursor over it first lets the same key press
 * delete the digit before it. For every input that uses the date mask.
 */
export function skipSlashOnBackspace(event: KeyboardEvent<HTMLInputElement>) {
  const input = event.currentTarget
  let at = input.selectionStart
  if (event.key !== 'Backspace' || at === null || at !== input.selectionEnd) return
  // A loop, because an emptied month leaves two slashes side by side.
  while (input.value[at - 1] === '/') at -= 1
  input.setSelectionRange(at, at)
}

/**
 * One expiry-date input of the review screen: a masked text field (the operator types digits,
 * the slashes appear by themselves) plus a button that opens the browser's date picker.
 *
 * Fully controlled and free of rules. What the text means, whether it is valid, and when it is
 * saved are decided by the screen that owns it (session-review.tsx); this component only shows
 * the text, the error, and reports what the operator did.
 *
 * This is NOT a scan field: it must not receive `inputMode="none"` from the "hide scan keyboard"
 * preference. The operator has to be able to type here.
 */
export function ExpiredDateField({
  id,
  itemName,
  text,
  error,
  min,
  max,
  onTextChange,
  onBlur,
  onPick,
}: {
  id: string
  itemName: string
  text: string
  error?: string
  /** Earliest and latest day the date picker offers, 'YYYY-MM-DD'. */
  min: string
  max: string
  onTextChange: (raw: string) => void
  onBlur: () => void
  onPick: (iso: string) => void
}) {
  const pickerRef = useRef<HTMLInputElement>(null)

  const openPicker = () => {
    const picker = pickerRef.current
    if (!picker) return
    // shortcut: showPicker() is missing on older WebViews; focusing the input is the fallback and
    // may not open a calendar there. Typing still works, so it only matters to check on a real PDT.
    try {
      picker.showPicker()
    } catch {
      picker.focus()
    }
  }

  return (
    <div className="mt-2">
      <label htmlFor={id} className="mb-1 block text-sm font-semibold text-fg-muted">
        Tanggal kedaluwarsa (opsional)
      </label>
      {/* `relative` keeps the sr-only (absolute) date input inside the list's scroller; without it
          the input stretches the whole page, which can then be swiped to a blank screen. */}
      <div className="relative flex gap-2">
        <input
          id={id}
          className={`${inputClass} min-w-0 flex-1 tabular-nums ${error ? 'border-danger-line' : 'border-line-strong'}`}
          inputMode="numeric"
          autoComplete="off"
          maxLength={10}
          placeholder="dd/mm/yyyy"
          value={text}
          aria-label={`Tanggal kedaluwarsa ${itemName}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={skipSlashOnBackspace}
          onBlur={onBlur}
        />
        <button
          type="button"
          className="touch-target shrink-0 rounded-lg border border-line-strong bg-control px-3 text-fg transition hover:bg-control-off"
          aria-label={`Pilih tanggal kedaluwarsa ${itemName} dari kalender`}
          onClick={openPicker}
        >
          <CalendarDays className="size-5" aria-hidden="true" />
        </button>
        {/* Always empty: a pick is reported through onPick and the shown value is the text field's.
            Being controlled with "" is what lets the same day be picked twice in a row. */}
        <input
          ref={pickerRef}
          type="date"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          min={min}
          max={max}
          value=""
          onChange={(event) => {
            if (event.target.value) onPick(event.target.value)
          }}
        />
      </div>
      {error ? (
        <span id={`${id}-error`} className="mt-1 block text-xs text-danger-text">
          {error}
        </span>
      ) : null}
    </div>
  )
}
