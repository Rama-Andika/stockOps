import { useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { localRepo, sessionTabKey } from '~/data/local-repo'
import { useSessionData } from '~/features/receiving/hooks/use-session-data'
import { useAppStore } from '~/app/store/app-store'
import { toast } from '~/platform/toast'
import { AppBar } from '~/app/app-bar'
import { ConfirmButton } from '~/ui/confirm-button'
import {
  ExpiredDateField,
  expiredDateFieldId,
  skipSlashOnBackspace,
} from '~/features/receiving/review/expired-date-field'
import { ReviewSummary } from '~/features/receiving/review/review-summary'
import { TransferDiffCard } from '~/features/receiving/review/transfer-diff-card'
import { VendorDocCard } from '~/features/receiving/session/vendor-doc-card'
import { useLive } from '~/data/use-live'
import type { LocalItem } from '~/data/local-db'
import { diffQuantities, notOnDocument, sumByItem } from '~/core/transfer/quantities'
import { Button, Card, EmptyState, inputClass, Loading, Notice } from '~/ui/primitives'
import { SESSION_STATUS } from '~/core/contracts/constants'
import { isOwnedBy, ownerName } from '~/features/receiving/logic/session-owner'
import { formatQty } from '~/core/format'
import {
  checkExpiredDateIso,
  checkExpiredDateText,
  formatExpiredDate,
  latestExpiredDateIso,
  maskExpiredDateInput,
  toLocalDateIso,
} from '~/core/receiving/expired-date'
import { toLocalDateTime } from '~/core/receiving/receive-date'

/**
 * Which cockpit tab to open on the way back. Mirrors `SessionTab` in
 * features/receiving/cockpit/session-tabs.tsx.
 */
type SessionTabTarget = 'scan' | 'items'

/** A copy of the map without one key. */
function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const next = { ...map }
  delete next[key]
  return next
}

/**
 * Step 2 of receiving: read back what was counted, fill in the vendor's document numbers, send.
 *
 * A route of its own, not a tab of the cockpit, so that finalizing cannot be reached without the
 * recap being on screen — and so the scanner wedge and the barcode focus effect, both of which
 * live in the cockpit, are structurally absent here instead of being switched off by a flag.
 *
 * This screen is allowed to scroll. The "never scrolls" invariant covers the scan loop, where the
 * operator works one-handed and repeatedly; this one is read once per session and a recap of
 * twenty lines must not be cut off to satisfy a height budget that does not apply.
 */
export function SessionReview({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate()
  const sync = useAppStore((state) => state.sync)
  const online = useAppStore((state) => state.online)
  const user = useAppStore((state) => state.user)
  const {
    session,
    lines,
    items,
    purchaseItemMap,
    unitMap,
    purchaseProgress,
    excessByPurchaseItem,
    qtySummary,
  } = useSessionData(sessionId)

  const [invoice, setInvoice] = useState('')
  const [doNumber, setDoNumber] = useState('')
  const [invoiceError, setInvoiceError] = useState(false)
  const [doNumberError, setDoNumberError] = useState(false)
  const [sending, setSending] = useState(false)
  // Expiry dates. `texts` holds ONLY what the operator typed and has not been saved yet, by line
  // id; a line without an entry shows its stored date. `errors` holds the message under a field.
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [bulkText, setBulkText] = useState('')
  const [bulkError, setBulkError] = useState('')
  // The transfer note lives in a ref, not in state: this screen renders every line of the document,
  // and a state here rendered all of them again on each key (over 1 second per key at 5000 lines).
  // null = nothing typed yet, so the stored note is the text.
  const typedNote = useRef<string | null>(null)
  // Which differences the operator has confirmed, as text: a tick does not carry over when the
  // differences change under it (the document was edited in the ERP and pulled again).
  const [confirmedDiffs, setConfirmedDiffs] = useState('')
  // A transfer has no vendor paperwork and no expiry dates to fill in; it shows the differences
  // against the document instead. The names are read here because an item that was not scanned
  // at all is still listed as short.
  const isTransfer = session?.kind === 'TRANSFER'
  const documentRows = [...purchaseItemMap.values()]
  // Counted items too: one the admin removed from the document still needs its name shown.
  const documentItemIds = [...documentRows, ...lines].map((row) => row.itemMasterId)
  const documentItems = useLive(
    () =>
      isTransfer
        ? localRepo.getItemMasters(documentItemIds)
        : Promise.resolve(new Map<string, LocalItem>()),
    [isTransfer, documentItemIds.join()],
    new Map<string, LocalItem>(),
  )

  // The device or browser Back button closes this screen with no blur and without going through
  // `saveDraftAndLeave`, so whatever valid date is still unsaved is written on the way out.
  const unsavedTexts = useRef(texts)
  unsavedTexts.current = texts
  useEffect(
    () => () => {
      const today = toLocalDateIso(new Date())
      for (const [lineId, text] of Object.entries(unsavedTexts.current)) {
        const result = checkExpiredDateText(text, today)
        if (!result.ok) continue
        localRepo
          .setLineExpiredDate(lineId, result.value)
          .catch(() => toast('danger', 'Tanggal gagal disimpan. Coba lagi.'))
      }
    },
    [],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: depending on `session` would overwrite what is being typed on every live update
  useEffect(() => {
    if (session) {
      setInvoice(session.invoiceNumber)
      setDoNumber(session.doNumber)
    }
  }, [session?.invoiceNumber, session?.doNumber])

  if (!session) return <Loading label="Memuat sesi…" />
  // Same window as in the cockpit: the shell is about to redirect to /login, and refusing the
  // screen as "somebody else's" would be the wrong reason.
  if (!user) return <Loading label="Memuat sesi…" />

  const toCockpit = () => {
    void navigate({ to: '/sessions/$sessionId', params: { sessionId } })
  }

  const today = toLocalDateIso(new Date())
  const noteText = () => typedNote.current ?? session.transferNote ?? ''
  // A transfer has one line per item, so one lookup per item instead of a search per row.
  const uomByItem = new Map(documentRows.map((row) => [row.itemMasterId, row.uomId]))
  const diffs = isTransfer ? diffQuantities(sumByItem(documentRows), sumByItem(lines)) : []
  const diffKey = diffs
    .filter((diff) => diff.short > 0 || diff.excess > 0)
    .map((diff) => `${diff.itemMasterId}:${diff.sent}:${diff.scanned}`)
    .join()

  const typeDate = (lineId: string, raw: string) => {
    setTexts((previous) => ({ ...previous, [lineId]: maskExpiredDateInput(raw) }))
    setErrors((previous) => without(previous, lineId))
  }

  /**
   * Validates what was typed for one line and, when it is fine, saves it (empty text saves null:
   * "no expiry date"). Returns false when the text is not a usable date; the message then shows
   * under the field and nothing is saved. Throws when the write itself fails.
   */
  const commitDate = async (lineId: string, text: string): Promise<boolean> => {
    const result = checkExpiredDateText(text, today)
    if (!result.ok) {
      setErrors((previous) => ({ ...previous, [lineId]: result.message }))
      return false
    }
    await localRepo.setLineExpiredDate(lineId, result.value)
    setTexts((previous) => without(previous, lineId))
    return true
  }

  /**
   * Commits every date that was typed but not saved yet and returns the ids of the lines whose
   * text is not a valid date. Needed because the send button is a press-and-hold: a touch release
   * can come after the hold has already finished, so a field is not guaranteed to have lost focus
   * (and saved itself on blur) by the time the screen has to read the dates.
   */
  const flushDates = async (): Promise<string[]> => {
    const bad: string[] = []
    for (const [lineId, text] of Object.entries(texts)) {
      if (!(await commitDate(lineId, text))) bad.push(lineId)
    }
    return bad
  }

  const pickDate = async (lineId: string, iso: string) => {
    const result = checkExpiredDateIso(iso, today)
    if (!result.ok) {
      setTexts((previous) => ({ ...previous, [lineId]: formatExpiredDate(iso) }))
      setErrors((previous) => ({ ...previous, [lineId]: result.message }))
      return
    }
    await localRepo.setLineExpiredDate(lineId, result.value)
    setTexts((previous) => without(previous, lineId))
    setErrors((previous) => without(previous, lineId))
  }

  const applyDateToEmptyLines = async () => {
    const result = checkExpiredDateText(bulkText, today)
    if (!result.ok) {
      setBulkError(result.message)
      return
    }
    if (result.value === null) {
      setBulkError('Isi tanggalnya dulu.')
      return
    }
    try {
      const changed = await localRepo.applyExpiredDateToEmptyLines(session.sessionId, result.value)
      // Whatever was half-typed on a line that was empty is replaced by the date just applied.
      const emptyIds = lines.filter((line) => !line.expiredDate).map((line) => line.lineId)
      setTexts((previous) => emptyIds.reduce((rest, lineId) => without(rest, lineId), previous))
      setErrors((previous) => emptyIds.reduce((rest, lineId) => without(rest, lineId), previous))
      setBulkText('')
      setBulkError('')
      if (changed === 0) toast('info', 'Tidak ada baris yang masih kosong.')
      else toast('success', `Tanggal diterapkan ke ${changed} baris.`)
    } catch {
      toast('danger', 'Tanggal gagal disimpan. Coba lagi.')
    }
  }

  // Everything that leaves this screen saves the draft first: this is its own route, so going
  // back unmounts it and the typed numbers would be gone. In the old three-tab cockpit the same
  // state survived a tab switch because the route component never unmounted.
  const saveDraftAndLeave = async (openTab?: SessionTabTarget) => {
    // Valid dates typed but not saved yet are saved; text that is not a valid date is dropped with
    // the screen, since it was never a date to begin with.
    try {
      await flushDates()
    } catch {
      toast('danger', 'Tanggal kedaluwarsa gagal disimpan. Jangan keluar dulu — coba lagi.')
      return
    }
    try {
      await localRepo.updateSessionDraft(session.sessionId, {
        invoiceNumber: invoice.trim(),
        doNumber: doNumber.trim(),
        ...(isTransfer ? { transferNote: noteText() } : {}),
      })
    } catch {
      // Staying put is the point: the numbers are still on screen, so they can be written down
      // or the button pressed again. Leaving would drop them in silence, and the operator has no
      // reason to expect that pressing back can erase what they just typed.
      toast('danger', 'Nomor dokumen gagal disimpan. Jangan keluar dulu — coba lagi.')
      return
    }
    // The tab preference is a convenience, not data: if this write fails the operator simply
    // lands on the scan tab, so it must never block leaving.
    if (openTab) {
      await localRepo.setMeta(sessionTabKey(sessionId), openTab).catch(() => undefined)
    }
    toCockpit()
  }

  // Only the owner may finalize. Through the UI this screen is already unreachable for anybody
  // else — the Review button lives in the cockpit's tab bar, which a read-only cockpit does not
  // render — so this guard exists for the URL being opened directly (history, a tab left open).
  //
  // Checked BEFORE the status guard so the message names the owner instead of claiming the
  // session is finished, which for a colleague's RUNNING session would simply be untrue.
  if (!isOwnedBy(session, user.userId)) {
    return (
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-3 pt-2">
          <AppBar title="Review & kirim" onBack={toCockpit} backLabel="Kembali ke sesi" />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          <Notice tone="warn">
            Sesi ini milik {ownerName(session)}. Hanya pemiliknya yang bisa menyelesaikan dan
            mengirim dokumen ini.
          </Notice>
          <Button className="mt-3 w-full" onClick={toCockpit}>
            Lihat sesi
          </Button>
        </div>
      </div>
    )
  }

  // A finalized session must not be able to walk back into this screen and send again:
  // `finalizeSession` does not check status, so it would push a SYNCED session back to PENDING.
  if (session.status !== SESSION_STATUS.RUNNING) {
    return (
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-3 pt-2">
          <AppBar title="Review & kirim" onBack={toCockpit} backLabel="Kembali ke sesi" />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          <Notice tone="info">
            Sesi ini sudah diselesaikan, jadi tidak bisa diubah atau dikirim lagi dari sini.
          </Notice>
          <Button className="mt-3 w-full" onClick={toCockpit}>
            Lihat sesi
          </Button>
        </div>
      </div>
    )
  }

  const handleSend = async () => {
    const invoiceMissing = !isTransfer && !invoice.trim()
    const doMissing = !isTransfer && !doNumber.trim()
    // Both flags are set on every attempt, not only when something is missing, so a field that
    // was filled in since the last attempt stops being red.
    setInvoiceError(invoiceMissing)
    setDoNumberError(doMissing)
    if (invoiceMissing || doMissing) {
      toast('danger', 'Nomor invoice dan nomor DO wajib diisi.')
      return
    }
    // A transfer may be sent with no line at all, through the "nothing arrived" tick below.
    if (lines.length === 0 && !isTransfer) {
      // Back to the scan tab, the way the pre-F5d flow did it: this screen cannot accept a scan,
      // so leaving the operator here is a soft dead end.
      toast('danger', 'Belum ada item yang discan.')
      void saveDraftAndLeave('scan')
      return
    }
    // The admin removed an item after it was counted. An empty map means the whole document is
    // gone from the device, which `finalizeSession` reports itself.
    if (
      isTransfer &&
      purchaseItemMap.size > 0 &&
      lines.some((line) => !purchaseItemMap.has(line.purchaseItemId))
    ) {
      toast('danger', 'Ada item yang sudah tidak ada di dokumen. Hapus dulu.')
      void saveDraftAndLeave('items')
      return
    }
    const nothingReceived = isTransfer && lines.length === 0
    if (diffKey && confirmedDiffs !== diffKey) {
      toast(
        'danger',
        nothingReceived
          ? 'Belum ada item yang discan. Scan barang, atau centang "Tidak ada barang diterima".'
          : 'Hitung ulang selisihnya, lalu centang kotak konfirmasi.',
      )
      document.getElementById('transfer-confirm')?.focus()
      return
    }
    if (nothingReceived && !noteText().trim()) {
      toast('danger', 'Isi alasan kenapa tidak ada barang diterima.')
      document.getElementById('transfer-note')?.focus()
      return
    }
    // A date still sitting in the bulk field was never applied; sending now would drop it without
    // a word, and a sent session cannot be edited on the device.
    if (bulkText) {
      toast('danger', 'Tanggal di isian atas belum diterapkan. Tekan Terapkan atau kosongkan.')
      document.getElementById('ed-bulk')?.focus()
      return
    }
    setSending(true)
    // Dates first: a text that is not a date stops the send here, on the row that needs fixing.
    let badLineIds: string[]
    try {
      badLineIds = await flushDates()
    } catch {
      setSending(false)
      toast('danger', 'Tanggal kedaluwarsa gagal disimpan. Coba lagi.')
      return
    }
    if (badLineIds.length > 0) {
      setSending(false)
      toast('danger', 'Ada tanggal kedaluwarsa yang tidak valid. Perbaiki atau kosongkan.')
      document.getElementById(expiredDateFieldId(badLineIds[0]!))?.focus()
      return
    }
    try {
      await localRepo.updateSessionDraft(session.sessionId, {
        invoiceNumber: invoice.trim(),
        doNumber: doNumber.trim(),
      })
      await localRepo.finalizeSession(session.sessionId, {
        invoiceNumber: invoice.trim(),
        doNumber: doNumber.trim(),
        receiveDate: session.receiveDate || toLocalDateTime(new Date()),
        transferNote: noteText(),
        nothingReceived,
      })
      const result = await sync()
      if (result.ok) {
        toast('success', 'Sesi selesai & tersinkron.')
      } else if (!online) {
        toast('info', 'Sesi disimpan. Menunggu sinkronisasi (offline).')
      } else {
        toast('danger', result.message)
      }
      // Back to the session either way: it is read-only now and shows its own status and, when
      // the push failed, the Upload button.
      toCockpit()
    } catch (error) {
      // Without this the only failure the operator can see is the absence of a change: the hold
      // completes, the progress bar fills, and nothing happens. A write can genuinely fail here
      // (quota exceeded, the database blocked by another tab), and the session stays RUNNING, so
      // retrying is the right move — but only if they are told to.
      toast('danger', error instanceof Error ? error.message : 'Gagal menyimpan sesi. Coba lagi.')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* Fixed header. The shell gives this route no padding of its own — see `isReview` in
          app/shell.tsx — so the horizontal gutter is stated here. */}
      <div className="shrink-0 px-3 pt-2">
        <AppBar
          title="Review & kirim"
          onBack={() => void saveDraftAndLeave()}
          backLabel="Kembali ke layar scan"
        />
      </div>

      {/* The only scrollable region. */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <ReviewSummary
          purchaseLabel={session.purchaseNumber ?? session.purchaseId}
          vendorName={session.vendorName ?? '-'}
          itemCount={lines.length}
          qtySummary={qtySummary}
          ordered={purchaseProgress?.orderedTotal ?? 0}
          serverReceived={purchaseProgress?.serverReceivedTotal ?? 0}
          localPending={purchaseProgress?.localPendingTotal ?? 0}
          // The callout speaks of admin approval, which a transfer does not have.
          overItemCount={isTransfer ? 0 : excessByPurchaseItem.size}
        />

        <div className="mt-3">
          {isTransfer ? (
            <TransferDiffCard
              diffs={diffs}
              removedItemIds={notOnDocument(sumByItem(documentRows), sumByItem(lines))}
              itemName={(id) => documentItems.get(id)?.name ?? id}
              unitName={(id) => {
                const uomId = uomByItem.get(id) ?? ''
                return unitMap.get(uomId) ?? uomId
              }}
              fromName={session.vendorName ?? '-'}
              note={noteText()}
              onNoteChange={(value) => {
                typedNote.current = value
              }}
              confirmed={confirmedDiffs === diffKey}
              onConfirmedChange={(ticked) => setConfirmedDiffs(ticked ? diffKey : '')}
            />
          ) : (
            <VendorDocCard
              invoice={invoice}
              doNumber={doNumber}
              editable
              invoiceError={invoiceError}
              doNumberError={doNumberError}
              onInvoiceChange={(value) => {
                setInvoice(value)
                setInvoiceError(false)
              }}
              onDoNumberChange={(value) => {
                setDoNumber(value)
                setDoNumberError(false)
              }}
            />
          )}
        </div>

        <div className="mt-3">
          {/* The recap rows are plain text, not buttons. Every row would have done the same
              thing — leave for the item tab — so N rows meant N keyboard stops between the DO
              field and the send button, 21 Tab presses on a twenty-line session. On a keypad
              device, where Tab is how you move at all, that is the opposite of usable. One
              button in the header says it once. */}
          <Card
            title={`Rekap item (${lines.length})`}
            actions={
              lines.length > 0 ? (
                <button
                  type="button"
                  className="touch-target shrink-0 rounded-lg px-3 text-sm font-semibold text-brand-soft transition hover:bg-raised"
                  onClick={() => void saveDraftAndLeave('items')}
                >
                  Ubah item
                </button>
              ) : null
            }
          >
            {lines.length > 0 && !isTransfer ? (
              <div className="mb-3 rounded-lg border border-line-soft p-3">
                <label htmlFor="ed-bulk" className="mb-1 block text-sm font-semibold text-fg-muted">
                  Tanggal kedaluwarsa untuk semua baris yang masih kosong
                </label>
                <div className="flex gap-2">
                  <input
                    id="ed-bulk"
                    className={`${inputClass} min-w-0 flex-1 tabular-nums ${bulkError ? 'border-danger-line' : 'border-line-strong'}`}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={10}
                    placeholder="dd/mm/yyyy"
                    value={bulkText}
                    aria-invalid={bulkError ? true : undefined}
                    onKeyDown={skipSlashOnBackspace}
                    onChange={(event) => {
                      setBulkText(maskExpiredDateInput(event.target.value))
                      setBulkError('')
                    }}
                  />
                  <Button
                    variant="secondary"
                    className="shrink-0"
                    onClick={() => void applyDateToEmptyLines()}
                  >
                    Terapkan
                  </Button>
                </div>
                {bulkError ? (
                  <span className="mt-1 block text-xs text-danger-text">{bulkError}</span>
                ) : null}
              </div>
            ) : null}
            <ul className="flex flex-col divide-y divide-line-soft">
              {lines.map((line) => {
                const item = items[line.itemMasterId]
                const purchaseItem = purchaseItemMap.get(line.purchaseItemId)
                const excess = excessByPurchaseItem.get(line.purchaseItemId) ?? 0
                const purchaseUnit = unitMap.get(line.uomPurchaseId) ?? line.uomPurchaseId
                return (
                  <li key={line.lineId} className="py-3">
                    <p className="font-semibold text-fg">{item?.name ?? line.itemMasterId}</p>
                    <p className="text-sm tabular-nums text-fg-subtle">
                      {formatQty(line.qty)} {purchaseUnit}
                      {purchaseItem
                        ? ` · ${isTransfer ? 'dikirim' : 'dipesan'} ${formatQty(purchaseItem.qty)} ${unitMap.get(purchaseItem.uomId) ?? ''}`
                        : isTransfer
                          ? ' · item tidak ada di dokumen ini'
                          : ' · item tidak ada di PO ini'}
                    </p>
                    {excess > 0 ? (
                      <p className="text-sm font-semibold tabular-nums text-warn-text">
                        Lebih {formatQty(excess)} {purchaseUnit} dari{' '}
                        {isTransfer ? 'yang dikirim' : 'pesanan'}
                      </p>
                    ) : null}
                    {/* A plain line, like the over-receive one above it, not a Badge: the recap rows
                        are text, and this is a fact about the row rather than a status of it. The
                        wording says PART, because a line can hold qty from both paths — see the
                        field's comment in local-db.ts. */}
                    {line.pickedManually ? (
                      <p className="text-sm font-semibold text-fg-muted">
                        Sebagian/seluruhnya dipilih manual dari daftar{' '}
                        {isTransfer ? 'dokumen' : 'PO'} — tidak diverifikasi barcode.
                      </p>
                    ) : null}
                    {isTransfer ? null : (
                      <ExpiredDateField
                        id={expiredDateFieldId(line.lineId)}
                        itemName={item?.name ?? line.itemMasterId}
                        text={texts[line.lineId] ?? formatExpiredDate(line.expiredDate)}
                        error={errors[line.lineId]}
                        min={today}
                        max={latestExpiredDateIso(today)}
                        onTextChange={(raw) => typeDate(line.lineId, raw)}
                        onBlur={() => {
                          const typed = texts[line.lineId]
                          if (typed === undefined) return
                          commitDate(line.lineId, typed).catch(() =>
                            toast('danger', 'Tanggal gagal disimpan. Coba lagi.'),
                          )
                        }}
                        onPick={(iso) => {
                          pickDate(line.lineId, iso).catch(() =>
                            toast('danger', 'Tanggal gagal disimpan. Coba lagi.'),
                          )
                        }}
                      />
                    )}
                  </li>
                )
              })}
              {lines.length === 0 ? (
                <li>
                  {/* Wrapped in <li>: a <p> as a direct child of <ul> is invalid, and a screen
                      reader walking the list role can skip it. */}
                  <EmptyState>Belum ada item. Kembali ke bagian Scan untuk menambah.</EmptyState>
                </li>
              ) : null}
            </ul>
          </Card>
        </div>
      </div>

      {/* Fixed footer: the send button must be reachable without scrolling past a twenty-line
          recap first. */}
      {/* `pt-2` with the 8px folded into the calc below, rather than `py-2` next to a separate
          safe-area padding class: Tailwind resolves two classes touching padding-bottom by
          stylesheet order, and the arbitrary-value one comes later, so `py-2` lost. On a PDT the
          inset is 0px, which left the helper text flush against the bottom edge.
          Write no bracket utility inside a comment — Tailwind scans source text, so the example
          itself would be compiled into a junk CSS rule. */}
      <div className="shrink-0 border-t border-line bg-chrome/95 px-3 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
        <ConfirmButton
          tone="primary"
          className="w-full"
          label="Selesaikan & kirim"
          confirmLabel="Tahan terus… sesi akan dikirim"
          disabled={sending}
          onConfirm={() => void handleSend()}
        />
        <p className="mt-1 text-center text-sm text-fg-subtle">
          Tahan 1,5 detik. Setelah diselesaikan, sesi tidak bisa diubah; dokumen terkirim otomatis
          saat perangkat online.
        </p>
      </div>
    </div>
  )
}
