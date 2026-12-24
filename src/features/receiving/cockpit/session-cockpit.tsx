import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo, useRef, useState } from 'react'
import { localRepo, sessionTabKey } from '~/data/local-repo'
import { useLive } from '~/data/use-live'
import { useScannerFocus } from '~/features/receiving/hooks/use-scanner-focus'
import { useSessionData } from '~/features/receiving/hooks/use-session-data'
import { useAppStore } from '~/app/store/app-store'
import { loadPreferences } from '~/platform/preferences'
import { createCockpitActions } from '~/features/receiving/cockpit/cockpit-actions'
import { toast } from '~/platform/toast'
import { AppBar } from '~/app/app-bar'
import { HoldDeleteAction } from '~/features/receiving/cockpit/hold-delete-action'
import { LineEditSheet } from '~/features/receiving/cockpit/line-edit-sheet'
import { SessionLineList } from '~/features/receiving/cockpit/session-line-list'
import {
  ReadOnlyActions,
  ReadOnlyBanners,
  VendorDocumentCard,
} from '~/features/receiving/cockpit/session-read-only'
import { SessionTabs, type SessionTab } from '~/features/receiving/cockpit/session-tabs'
import { ItemPicker } from '~/features/receiving/cockpit/item-picker'
import { ScanBar } from '~/features/receiving/cockpit/scan-bar'
import { ScanHero, type ScanHeroState } from '~/features/receiving/cockpit/scan-hero'
import { SessionContextStrip } from '~/features/receiving/cockpit/session-context-strip'
import { SessionOwnerGate } from '~/features/receiving/session/session-owner-gate'
import { Badge, Loading, Notice } from '~/ui/primitives'
import {
  SESSION_STATUS,
  SESSION_STATUS_LABEL,
  TRANSFER_CHANGED_CODE,
} from '~/core/contracts/constants'
import { formatQty } from '~/core/format'
import { buildPickerItems } from '~/features/receiving/logic/item-picker'
import { canEditSession, isOwnedBy, ownerName } from '~/features/receiving/logic/session-owner'
import { sessionStatusTone } from '~/features/receiving/logic/session-view'

export function SessionCockpit({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate()

  // Shared with the review screen — see src/features/receiving/hooks/use-session-data.ts. Called before any
  // early return, like every other hook in this component.
  const { session, lines, items, purchaseItemMap, unitMap, purchaseProgress, overLineIds } =
    useSessionData(sessionId)

  const [scan, setScan] = useState('')
  const [qty, setQty] = useState('1')
  const [qtyTouched, setQtyTouched] = useState(false)
  const [heroState, setHeroState] = useState<ScanHeroState>({ kind: 'IDLE' })
  /**
   * What the last successful addition did, so undo can take back exactly that much. A ref, not
   * state: it is never rendered, and as state every scan would cost one extra render of the whole
   * cockpit.
   *
   * `clearPickedOnUndo` is true only for a pick that RAISED the line's manual flag — i.e. the line
   * was not flagged before. Undo then lowers it again, so the badge never claims "part of this qty
   * was never scanned" about a line that, after the undo, is pure scan. It is false for every scan,
   * because a scan never raises the flag and must never lower one that was already up.
   */
  const lastScanRef = useRef<{
    lineId: string
    addedQty: number
    clearPickedOnUndo: boolean
  } | null>(null)
  const [editingLineId, setEditingLineId] = useState<string | null>(null)
  /**
   * Whether the PO item picker is open. It is BOTH the render switch and part of the condition for
   * the scanner focus below — see the comment in `features/receiving/cockpit/item-picker.tsx`: while
   * this overlay is up, the barcode field must not take focus back and the scanner wedge must not
   * redirect keystrokes into it, or the picker's search field cannot be typed into at all.
   */
  const [pickerOpen, setPickerOpen] = useState(false)
  /**
   * Read ONCE per mount, not subscribed. Pengaturan is a different route, so coming back from it
   * remounts this component and picks up the new value; `playFeedback` reads preferences the same
   * way, on every call, with no subscription anywhere.
   */
  const [manualPickEnabled] = useState(() => loadPreferences().manualPick)
  /**
   * Read ONCE per mount, exactly like `manualPickEnabled` above, so a change made in Pengaturan
   * applies when the operator comes back to the session and never in the middle of a scan.
   * It is only handed to `ScanBar`; no other field on this screen reads it.
   */
  const [hideKeyboardEnabled] = useState(() => loadPreferences().hideScanKeyboard)
  // Lives here, not in ScanBar: ScanBar unmounts on every tab switch, so keeping it there would
  // reopen the keypad each time the operator comes back to the scan tab. It always starts closed —
  // the "123" button is the only way in, and the qty field itself is always typable.
  const [padOpen, setPadOpen] = useState(false)
  const tabMetaKey = sessionTabKey(sessionId)
  const savedTab = useLive(() => localRepo.getMeta(tabMetaKey), [tabMetaKey], null)
  const user = useAppStore((state) => state.user)
  const currentUserId = user?.userId ?? null
  // Whether this operator may still work in the PO's location. The fallback is `true` on purpose:
  // while the answer is loading, and in a render without IndexedDB, the screen behaves as before;
  // the server enforces access at sync time either way.
  const hasLocationAccess = useLive(
    async () =>
      session && currentUserId
        ? localRepo.canAccessPurchase(currentUserId, session.purchaseId)
        : true,
    [currentUserId, session?.purchaseId],
    true,
  )
  /**
   * The PO's own lines, loaded ONLY while the picker is open: this component re-renders on every
   * character the scanner types, and the scan loop must not pay for a list it is not showing.
   *
   * `getPurchaseDetail` is reused as-is instead of getting a leaner sibling. It already returns,
   * per PO line, the master row (name, code, all three barcodes) and the three qty numbers that
   * `buildPickerItems` needs — so a new repository method would only be a second definition of the
   * same query, free to drift.
   */
  const pickerDetail = useLive(
    async () =>
      pickerOpen && session ? localRepo.getPurchaseDetail(session.purchaseId, currentUserId) : null,
    [pickerOpen, session?.purchaseId, currentUserId],
    null,
  )
  /**
   * `lines` is this session's own lines, which is what makes "sudah N di sesi ini" honest — see the
   * note on `buildPickerItems` about `localPendingQty` counting a colleague's running session too.
   */
  const pickerItems = useMemo(
    () =>
      pickerDetail
        ? buildPickerItems(pickerDetail.items, lines, (uomId) => unitMap.get(uomId) ?? uomId)
        : [],
    [pickerDetail, lines, unitMap],
  )
  // Anything other than 'items' falls back to 'scan', which also migrates a device that still has
  // 'docs' saved from before the review screen existed: the value stays in Dexie until the
  // session is deleted, so it must not be able to select a tab that is gone.
  const tab: SessionTab = savedTab === 'items' ? 'items' : 'scan'
  const setTab = (next: SessionTab) => {
    localRepo.setMeta(tabMetaKey, next).catch(() => {
      toast('danger', 'Gagal berpindah bagian. Coba lagi.')
    })
  }
  const scanRef = useRef<HTMLInputElement>(null)
  // Scans are saved strictly one after another (FIFO), even when the scanner is faster than IndexedDB.
  const scanQueueRef = useRef<Promise<void>>(Promise.resolve())
  /**
   * The cockpit's own scroller, handed to the session-line list so it can render only the rows on
   * screen. It cannot use the shell's <main>: on this route <main> is overflow-hidden
   * (`isSessionFlow` in app/shell.tsx) and the element below is what actually scrolls.
   * Declared here, with the other refs and before the early returns, because this file's hook
   * order is load-bearing.
   */
  const scrollRef = useRef<HTMLDivElement>(null)
  // Acknowledgement of the ownership gate below. Route state on purpose — not a search param,
  // not persisted: it lasts exactly as long as this screen stays open, so reopening the session
  // asks again. It is the cheap half of the rule; the half that actually protects the document is
  // `canEdit`, which does not depend on it at all.
  const [ownerAcknowledged, setOwnerAcknowledged] = useState(false)
  // Plain consts, deliberately computed HERE: the scanner focus below needs "may this operator
  // scan into this session", and it cannot read `editable`, which is declared after the early
  // return for a missing session. Editing needs RUNNING, ownership and access to the PO's location.
  const isOwner = Boolean(session && isOwnedBy(session, currentUserId))
  const canEdit = Boolean(session && canEditSession(session, currentUserId)) && hasLocationAccess

  // The barcode field exists only on the scan tab, and an open qty sheet or picker owns the focus.
  useScannerFocus(scanRef, canEdit && tab === 'scan' && !editingLineId && !pickerOpen, setScan)

  const dismissHero = useCallback(() => setHeroState({ kind: 'IDLE' }), [])

  if (!session) return <Loading label="Memuat sesi…" />
  // No logged-in user means the shell is about to redirect to /login (app/shell.tsx).
  // Showing the ownership gate in that window would claim a session is somebody else's purely
  // because nobody is logged in yet.
  if (!user) return <Loading label="Memuat sesi…" />

  // Step 1 of the rule: acknowledge whose session this is. Shown for every status — a colleague's
  // finished document is no more mine than their running one — and shown INSTEAD of the cockpit,
  // so the scanner wedge never runs for a non-owner.
  if (!isOwner && !ownerAcknowledged) {
    return (
      <SessionOwnerGate
        ownerName={ownerName(session)}
        createdAt={session.createdAt}
        onAcknowledge={() => setOwnerAcknowledged(true)}
      />
    )
  }

  // Step 2: `editable` now means "RUNNING **and** mine". Every control that can change the
  // session already keys off it — scan bar, tab bar, qty sheet, the per-line button, the cancel
  // button — so a non-owner gets the read-only cockpit without any of them learning a new rule.
  const editable = canEdit
  const isTransfer = session.kind === 'TRANSFER'
  const editingLine = editingLineId
    ? (lines.find((line) => line.lineId === editingLineId) ?? null)
    : null
  const editingPurchaseItem = editingLine
    ? purchaseItemMap.get(editingLine.purchaseItemId)
    : undefined
  const editingItem = editingLine ? items[editingLine.itemMasterId] : undefined

  const actions = createCockpitActions({
    repo: localRepo,
    navigate,
    sessionId: session.sessionId,
    purchaseId: session.purchaseId,
    currentUserId,
    isTransfer,
    unitMap,
    scanRef,
    lastScanRef,
    scanQueueRef,
    setHeroState,
    setQty,
    setQtyTouched,
    setPickerOpen,
  })
  const { handleUndo, openPurchase, handlePick } = actions

  const handleAdd = () => {
    const code = scan.trim()
    if (!code) return
    const qtyText = qty
    // Scanners type like a keyboard: clear the field synchronously so the next burst
    // starts on an empty input, then save scans one after another.
    setScan('')
    actions.enqueueScan(code, qtyText)
  }

  // Step 2 of receiving lives on its own route. The draft is saved there, on the way out, so
  // nothing needs to be written here first.
  const openReview = () => {
    void navigate({ to: '/sessions/review/$sessionId', params: { sessionId } })
  }

  const handleCancel = async () => {
    try {
      await localRepo.deleteSession(session.sessionId)
    } catch {
      toast('danger', 'Sesi gagal dihapus. Coba lagi.')
      return
    }
    void navigate({ to: '/sessions' })
  }

  return (
    <div className="flex h-full flex-col">
      {/* Fixed header: never scrolls. */}
      <div className="shrink-0 px-3 pt-2">
        <AppBar
          title="Terima barang"
          backTo="/sessions"
          backLabel="Kembali ke daftar sesi"
          actions={
            <Badge tone={sessionStatusTone(session.status)}>
              {SESSION_STATUS_LABEL[session.status]}
            </Badge>
          }
        />
        {/* No over-receive line here any more: session.overReceive is written only by markSynced,
            so it could only ever be true on a document that already reached the server — never
            while scanning. The warning BEFORE sending is the review screen's callout, and the
            one AFTER is on the send-status row. */}
        <SessionContextStrip
          purchaseLabel={session.purchaseNumber ?? session.purchaseId}
          vendorName={
            isTransfer ? `Dari ${session.vendorName ?? '-'}` : (session.vendorName ?? '-')
          }
          itemCount={lines.length}
          ordered={purchaseProgress?.orderedTotal ?? 0}
          serverReceived={purchaseProgress?.serverReceivedTotal ?? 0}
          localPending={purchaseProgress?.localPendingTotal ?? 0}
          documentGone={purchaseProgress?.items.size === 0}
        />
      </div>

      {/* The only scrollable region. It is the tab panel while the session is editable. */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
        role={editable ? 'tabpanel' : undefined}
        id={editable ? 'session-tab-panel' : undefined}
        aria-labelledby={editable ? `session-tab-${tab}` : undefined}
      >
        <div className="flex flex-col gap-3">
          {editable ? null : (
            <ReadOnlyBanners
              session={session}
              isOwner={isOwner}
              hasLocationAccess={hasLocationAccess}
              hasLineBadges={overLineIds.size > 0}
            />
          )}

          {/* Only until the next scan: the scan loop has to fit the screen without scrolling. */}
          {editable &&
          session.failureCode === TRANSFER_CHANGED_CODE &&
          heroState.kind === 'IDLE' ? (
            <Notice tone="warn">{session.lastError}</Notice>
          ) : null}

          {editable && tab === 'scan' ? (
            <ScanHero
              isTransfer={isTransfer}
              state={heroState}
              onUndo={() => void handleUndo()}
              onDismiss={dismissHero}
              onOpenPurchase={(purchaseId) => void openPurchase(purchaseId)}
              // Only the NOT_FOUND card uses this — see the prop's own comment in cockpit/scan-hero.tsx.
              onPickFromPo={manualPickEnabled ? () => setPickerOpen(true) : undefined}
            />
          ) : null}

          {!editable || tab === 'items' ? (
            <SessionLineList
              isTransfer={isTransfer}
              nothingReceived={session.nothingReceived}
              lines={lines}
              items={items}
              purchaseItemMap={purchaseItemMap}
              unitMap={unitMap}
              overLineIds={overLineIds}
              editable={editable}
              scrollRef={scrollRef}
              onSelect={setEditingLineId}
            />
          ) : null}

          {/* Hold-to-cancel sits on the item tab, not in the review screen's footer: nothing
            destructive should share a row with the send button. */}
          {editable && tab === 'items' ? (
            <HoldDeleteAction
              label="Batalkan sesi ini"
              confirmLabel="Tahan terus… sesi akan dibatalkan"
              onConfirm={() => void handleCancel()}
            />
          ) : null}

          {/* On a RUNNING session these numbers are edited on the review screen. The condition is
            the STATUS, not `editable`: a colleague's RUNNING session has not filled them in yet,
            so showing empty labels would read as missing paperwork. */}
          {session.status !== SESSION_STATUS.RUNNING ? (
            <VendorDocumentCard session={session} />
          ) : null}

          {editable ? null : (
            <ReadOnlyActions
              session={session}
              isOwner={isOwner}
              hasLocationAccess={hasLocationAccess}
              onDiscard={() => void handleCancel()}
            />
          )}
        </div>
      </div>

      {/* Fixed bottom: scan bar + tab bar. Never scrolls. */}
      {editable ? (
        <div className="shrink-0 border-t border-line bg-chrome/95 pb-[env(safe-area-inset-bottom)]">
          {tab === 'scan' ? (
            <div className="px-3 py-2">
              <ScanBar
                isTransfer={isTransfer}
                scan={scan}
                qty={qty}
                qtyTouched={qtyTouched}
                scanRef={scanRef}
                padOpen={padOpen}
                onPadOpenChange={setPadOpen}
                onScanChange={setScan}
                onQtyChange={(value) => {
                  setQty(value)
                  setQtyTouched(true)
                }}
                onAdd={() => void handleAdd()}
                hideKeyboard={hideKeyboardEnabled}
                // `undefined` when the operator turned the feature off in Pengaturan: that is the
                // whole switch, and ScanBar then renders exactly the old disabled "+".
                onOpenPicker={manualPickEnabled ? () => setPickerOpen(true) : undefined}
                // Escape clears a result that is WAITING for the operator. The success card is
                // not waiting — it is replaced by the next scan — and clearing it would remove
                // "Batalkan scan ini", the only route to the precise undo of the last increment.
                onEscape={() => {
                  if (heroState.kind !== 'OK') dismissHero()
                }}
              />
            </div>
          ) : null}
          <SessionTabs
            value={tab}
            onChange={setTab}
            itemCount={lines.length}
            onReview={openReview}
            // A transfer has no vendor paperwork, so nothing can be missing.
            docsComplete={
              isTransfer || Boolean(session.invoiceNumber.trim() && session.doNumber.trim())
            }
          />
        </div>
      ) : null}

      {/* Rendered last and positioned `fixed`, so it covers the scan bar and the tab bar instead of
          being clipped by them. Gated on `editable`, so a colleague's document and a finalised one
          have no way in — the same gate every other control that writes to the session uses. */}
      {editable && pickerOpen ? (
        <ItemPicker
          isTransfer={isTransfer}
          purchaseLabel={session.purchaseNumber ?? session.purchaseId}
          items={pickerItems}
          onPick={handlePick}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}

      {editable && editingLine && editingItem ? (
        <LineEditSheet
          key={editingLine.lineId}
          isTransfer={isTransfer}
          line={editingLine}
          itemName={editingItem.name}
          purchaseUnit={unitMap.get(editingLine.uomPurchaseId) ?? editingLine.uomPurchaseId}
          stockUnit={unitMap.get(editingLine.uomId) ?? editingLine.uomId}
          orderedText={
            editingPurchaseItem
              ? `${isTransfer ? 'Dikirim' : 'Dipesan'} ${formatQty(editingPurchaseItem.qty)} ${unitMap.get(editingPurchaseItem.uomId) ?? ''}`
              : isTransfer
                ? 'Item tidak ditemukan pada dokumen'
                : 'Item tidak ditemukan pada PO'
          }
          onQtyChange={(nextQty) => {
            localRepo.setLineQty(editingLine.lineId, nextQty).catch(() => {
              toast('danger', 'Qty gagal disimpan. Coba lagi.')
            })
          }}
          onRemove={() => {
            const { lineId } = editingLine
            localRepo.removeLine(lineId).then(
              () => {
                // The result card of the scan tab still names this line as counted.
                if (lastScanRef.current?.lineId !== lineId) return
                lastScanRef.current = null
                dismissHero()
              },
              () => {
                toast('danger', 'Item gagal dihapus. Coba lagi.')
              },
            )
          }}
          onClose={() => setEditingLineId(null)}
        />
      ) : null}
    </div>
  )
}
