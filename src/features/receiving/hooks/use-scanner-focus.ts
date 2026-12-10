import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { setScanFocusHandler } from '~/platform/scan-focus'

/**
 * Keeps what the scanner types landing in the barcode field.
 *
 * `active` is true only while that field is the one that should get the keys: the session is
 * editable, the scan tab is showing, and no dialog with a text field of its own (qty sheet, item
 * picker) is open. All three effects share that one condition on purpose: with a dialog open the
 * focus is ITS business, and a read-only screen must not claim the scanner.
 */
export function useScannerFocus(
  scanRef: RefObject<HTMLInputElement | null>,
  active: boolean,
  setScan: Dispatch<SetStateAction<string>>,
): void {
  // Give the field the focus whenever it becomes the target: on opening the screen, on coming back
  // to the scan tab (the field is remounted then), and when a dialog closes — otherwise the
  // scanner's Enter would press the previously focused button and reopen the sheet.
  useEffect(() => {
    if (!active) return
    const frame = window.requestAnimationFrame(() => scanRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [active, scanRef])

  // Scanner wedge. The effect above only runs when `active` changes, so a tap on dead space (the
  // context strip, the empty area of the scan result, the app bar title) drops focus to <body> and
  // nothing brings it back: the scanner then types into nowhere and the scan is lost in silence.
  // This catches printable keystrokes that landed outside any text field and redirects them — the
  // triggering character included — into the barcode field. From the second character onwards the
  // field has focus and receives them normally, and the scanner's closing Enter lands there too.
  useEffect(() => {
    // The listener sits on `window`. Left on while the item picker is open, a tap on the picker's
    // heading would send every further character into the barcode field BEHIND the overlay.
    if (!active) return
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      // Printable characters only: Enter, Tab, Escape and the arrows must keep working.
      if (event.key.length !== 1) return
      // Space activates a focused button; swallowing it would break keyboard operation.
      if (event.key === ' ') return
      const target = event.target
      // Every element that legitimately swallows typing. `<select>` and contenteditable do not
      // exist on this screen today; they are listed so that adding one later cannot silently
      // start redirecting its keystrokes into the barcode field.
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return
      }
      const field = scanRef.current
      if (!field) return
      event.preventDefault()
      field.focus()
      setScan((previous) => previous + event.key)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [active, scanRef, setScan])

  // Lets the app bar put the focus back into the barcode field — see src/platform/scan-focus.ts.
  // The "Nanti" button of the update banner lives in the app bar, which is a SIBLING of the scan
  // route, so it has no other way to reach the field. With no handler registered,
  // `requestScanFocus()` is simply a no-op.
  useEffect(() => {
    if (!active) return
    setScanFocusHandler(() => scanRef.current?.focus())
    return () => setScanFocusHandler(null)
  }, [active, scanRef])
}
