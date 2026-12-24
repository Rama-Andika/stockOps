import type { useNavigate } from '@tanstack/react-router'
import type { LocalSessionItem } from '~/data/local-db'
import type { LocalRepository } from '~/data/local-repo'
import type { ScanHeroState } from '~/features/receiving/cockpit/scan-hero'
import { findRunningSessionForPurchase } from '~/features/receiving/logic/session-owner'
import { addPickedItem, addScannedItem } from '~/features/receiving/scanning'
import { playFeedback } from '~/platform/feedback'
import { toast } from '~/platform/toast'

/** What the last successful addition did, so undo can take back exactly that much. */
export interface LastAddition {
  lineId: string
  addedQty: number
  /** True only for a pick that RAISED the line's manual flag (see handleUndo). */
  clearPickedOnUndo: boolean
}

/**
 * Everything the actions need from the screen. The refs are passed as they are (not their values):
 * the actions read `current` at the moment they run, inside the serial queue.
 */
export interface CockpitActionDeps {
  repo: LocalRepository
  navigate: ReturnType<typeof useNavigate>
  sessionId: string
  purchaseId: string
  currentUserId: string | null
  /** A transfer session never points at another document for an item that is not on it. */
  isTransfer?: boolean
  unitMap: ReadonlyMap<string, string>
  scanRef: { readonly current: HTMLInputElement | null }
  lastScanRef: { current: LastAddition | null }
  scanQueueRef: { current: Promise<void> }
  setHeroState: (state: ScanHeroState) => void
  setQty: (value: string) => void
  setQtyTouched: (value: boolean) => void
  setPickerOpen: (open: boolean) => void
}

/**
 * The scan cockpit's actions: adding a scanned or picked line, undoing the last addition and the
 * shortcut to another PO. A plain function, NOT a hook: the cockpit calls it after its early
 * returns, where `session` is known to exist, exactly where the handlers used to be defined.
 *
 * Scans and picks go through ONE serial queue (`enqueue`), so they are saved strictly one after
 * another even when the scanner is faster than IndexedDB, and a pick cannot interleave with a
 * burst the scanner already fired.
 */
export function createCockpitActions(deps: CockpitActionDeps) {
  const { repo, navigate, sessionId, purchaseId, currentUserId, scanRef, lastScanRef } = deps

  /**
   * Runs a task after every task already queued. processScan and processPick handle their own
   * errors; the catch only keeps the queue alive should that handling itself throw (for example in
   * the feedback), so later scans are never dropped.
   */
  const enqueue = (task: () => Promise<void>) => {
    deps.scanQueueRef.current = deps.scanQueueRef.current.then(task).catch(() => undefined)
  }

  /**
   * The OK/OVER card for ONE successful addition. Shared by the scanner and the PO picker, so both
   * report a receipt the same way — over-receive included.
   *
   * Keeping it in one place is what stops the picker from quietly skipping the OVER card, which is
   * the only warning the operator gets at the moment a qty goes above the order. A second copy of
   * "excess = serverReceived + line.qty − ordered" is exactly the kind of duplication that drifts.
   *
   * Declared inside the factory because it reads `deps.unitMap`. It holds no state of its own.
   */
  const addedHero = (
    itemName: string,
    itemCode: string | null,
    addedQty: number,
    line: LocalSessionItem,
    ordered: number,
    serverReceived: number,
  ): ScanHeroState => {
    // `line.qty` is the line's total AFTER the merge, so this is the item's new total, not the
    // addition. That is what both cards report.
    const itemTotal = serverReceived + line.qty
    const excess = itemTotal - ordered
    const purchaseUnit = deps.unitMap.get(line.uomPurchaseId) ?? line.uomPurchaseId
    if (excess > 0) {
      return {
        kind: 'OVER',
        itemName,
        ordered,
        newTotal: itemTotal,
        excess,
        unit: purchaseUnit,
      }
    }
    return {
      kind: 'OK',
      itemName,
      itemCode,
      addedQty,
      purchaseUnit,
      stockQty: addedQty * line.convQty,
      stockUnit: deps.unitMap.get(line.uomId) ?? line.uomId,
      itemOrdered: ordered,
      itemTotal,
      itemServerReceived: serverReceived,
    }
  }

  const processScan = async (code: string, qtyText: string) => {
    try {
      const addedQty = Number(qtyText)
      const result = await addScannedItem(repo, sessionId, purchaseId, code, addedQty)
      if (result.ok && result.line && result.resolution.purchaseItem && result.resolution.item) {
        const purchaseItem = result.resolution.purchaseItem
        const line = result.line
        const hero = addedHero(
          result.resolution.item.name,
          result.resolution.item.code,
          addedQty,
          line,
          Number(purchaseItem.qty ?? 0),
          Number(purchaseItem.receivedQty ?? 0),
        )
        // A scan never raises the manual flag, so undo of a scan must never lower one that was
        // already up: that flag belongs to an earlier pick this undo has nothing to do with.
        lastScanRef.current = {
          lineId: line.lineId,
          addedQty,
          clearPickedOnUndo: false,
        }
        deps.setHeroState(hero)
        playFeedback(hero.kind === 'OVER' ? 'over' : 'success')
        deps.setQty('1')
        deps.setQtyTouched(false)
      } else if (result.resolution.status === 'ITEM_NOT_FOUND') {
        lastScanRef.current = null
        deps.setHeroState({ kind: 'NOT_FOUND', scannedCode: code })
        playFeedback('danger')
      } else if (result.resolution.status === 'NOT_IN_PO') {
        lastScanRef.current = null
        // Sounded BEFORE the lookup below, like the three other branches do. In a noisy dock the
        // beep is what the operator goes by, and until the lookup resolves the card still shows
        // the PREVIOUS scan — so waiting would leave a stale success on screen, unannounced.
        playFeedback('warn')
        // Only reachable when the item resolved, so this lookup runs at most once per rejected
        // scan — and it uses the itemMasterId index, so it does not scan the table.
        const scannedItem = result.resolution.item
        const others =
          scannedItem && !deps.isTransfer
            ? await repo.findPurchasesWithItem(scannedItem.itemMasterId, purchaseId, currentUserId)
            : null
        const [firstOther] = others?.rows ?? []
        deps.setHeroState({
          kind: 'NOT_IN_PO',
          itemName: scannedItem?.name ?? code,
          otherPurchase: firstOther ?? null,
          // `total`, not `rows.length`: the list is capped at five POs, the count is not.
          otherCount: Math.max(0, (others?.total ?? 0) - 1),
        })
      } else {
        // Resolution succeeded but the line was rejected (today: qty <= 0). Show the real reason
        // instead of mislabelling it as "not part of this PO".
        lastScanRef.current = null
        toast('danger', result.message)
        playFeedback('danger')
      }
    } catch (error) {
      lastScanRef.current = null
      deps.setHeroState({ kind: 'NOT_FOUND', scannedCode: code })
      toast('danger', error instanceof Error ? error.message : 'Gagal menyimpan hasil scan.')
      playFeedback('danger')
    } finally {
      scanRef.current?.focus()
    }
  }

  /**
   * Writes one picked line. Deliberately shaped like `processScan`: same resolution type, same
   * card, same sound, same return of focus to the barcode field.
   *
   * The failure branch does NOT show the NOT_FOUND card. That card is about a barcode, and this
   * path never had one — `addPickedItem`'s two failures are both "the device's data is incomplete",
   * which is a sentence, not a card. They are also not reachable through the picker's UI, which
   * disables a row whose master row is missing.
   */
  const processPick = async (purchaseItemId: string, pickedQty: number) => {
    try {
      /**
       * Read from the DATABASE, here inside the queued task, immediately before the write — never
       * from the `pickerItems` snapshot the operator tapped.
       *
       * `clearPickedOnUndo` is `!pickedBefore`, so a stale `false` does not fail safe: it would make
       * undo CLEAR a flag an earlier pick had legitimately raised, leaving a line whose remaining qty
       * never saw a barcode without the badge that says so. The opposite staleness cannot happen —
       * only `handleUndo` ever lowers the flag, and it empties `lastScanRef` first. Inside the serial
       * queue this read is also ordered after every addition already in flight.
       */
      const existing = await repo.findSessionLine(sessionId, purchaseItemId)
      const pickedBefore = existing?.pickedManually ?? false
      const result = await addPickedItem(repo, sessionId, purchaseId, purchaseItemId, pickedQty)
      const item = result.resolution.item
      const purchaseItem = result.resolution.purchaseItem
      if (result.ok && result.line && purchaseItem && item) {
        const line = result.line
        const hero = addedHero(
          item.name,
          item.code,
          pickedQty,
          line,
          Number(purchaseItem.qty ?? 0),
          Number(purchaseItem.receivedQty ?? 0),
        )
        // Undo lowers the flag again only when THIS addition is what raised it.
        lastScanRef.current = {
          lineId: line.lineId,
          addedQty: pickedQty,
          clearPickedOnUndo: !pickedBefore,
        }
        deps.setHeroState(hero)
        playFeedback(hero.kind === 'OVER' ? 'over' : 'success')
      } else {
        lastScanRef.current = null
        toast('danger', result.message)
        playFeedback('danger')
      }
    } catch (error) {
      lastScanRef.current = null
      toast('danger', error instanceof Error ? error.message : 'Gagal menyimpan item.')
      playFeedback('danger')
    } finally {
      scanRef.current?.focus()
    }
  }

  return {
    /**
     * Saves one scan after the scans already waiting. The caller reads and clears its own input
     * field first (see handleAdd in the cockpit) and passes the code and the qty it read.
     */
    enqueueScan(code: string, qtyText: string) {
      enqueue(() => processScan(code, qtyText))
    },

    /**
     * Undo takes back exactly the qty the last addition added — a scan or a pick, the same way.
     * `addOrIncrementLine` merges repeated additions for one item into a single line, so removing the
     * whole line would delete more than the last addition; the line is only removed when nothing
     * would be left.
     *
     * The manual flag is lowered only when `clearPickedOnUndo` says this very addition raised it.
     * Nothing else in the app lowers it — see `addOrIncrementLine`, where it can only go up.
     */
    async handleUndo() {
      const target = lastScanRef.current
      if (!target) return
      lastScanRef.current = null
      deps.setHeroState({ kind: 'IDLE' })
      try {
        const line = await repo.db.sessionItems.get(target.lineId)
        if (!line) return
        const next = line.qty - target.addedQty
        if (next > 0) {
          await repo.setLineQty(target.lineId, next)
          if (target.clearPickedOnUndo) await repo.setLinePickedManually(target.lineId, false)
        } else {
          // The whole line goes, and the flag goes with it. No second write needed.
          await repo.removeLine(target.lineId)
        }
        // "Penambahan", not "Scan": one undo serves both paths now, and on the picker path there was
        // no scan to speak of.
        toast('info', 'Penambahan terakhir dibatalkan.')
      } catch {
        toast('danger', 'Gagal membatalkan penambahan terakhir.')
      } finally {
        scanRef.current?.focus()
      }
    },

    /**
     * "Buka PO itu" on the NOT_IN_PO card. When this operator already has a RUNNING session of their
     * OWN for that PO, go straight to it instead of to the PO detail screen.
     *
     * Since "dedupe sesi per PO" the PO screen would catch the duplicate too — it asks
     * `findRunningSessionForPurchase` before creating anything and opens `DuplicateSessionSheet`. So
     * this is no longer the only guard against recording one delivery twice; it is the shorter road.
     * Keep it: dropping it turns one tap into three, and it lands the operator back in the session
     * they were already filling instead of in a sheet asking about it.
     *
     * The owner filter inside the helper is what keeps the shortcut useful: a colleague's RUNNING
     * session for that PO is not something this operator may continue, so jumping into it would
     * strand them on the ownership gate, whose only exits are "look" and "back to the list" — never
     * the PO screen, which is exactly where they ARE allowed to start a session of their own (with
     * the warning that names the other operator). Either way the session being left stays RUNNING in
     * Dexie and is reachable from the session list.
     */
    async openPurchase(targetPurchaseId: string) {
      const existing = findRunningSessionForPurchase(
        await repo.runningSessions(),
        targetPurchaseId,
        currentUserId,
      )
      if (existing) {
        void navigate({
          to: '/sessions/$sessionId',
          params: { sessionId: existing.sessionId },
        })
        return
      }
      void navigate({ to: '/pos/$purchaseId', params: { purchaseId: targetPurchaseId } })
    },

    /**
     * "Tambahkan ke sesi" in the picker. Closes the picker, then queues the pick.
     *
     * It goes through the SAME serial queue as `enqueueScan`, so a pick cannot interleave with a
     * burst the scanner already fired — `addOrIncrementLine` is transactional either way, but the
     * card and `lastScanRef` would otherwise be able to describe a different addition than the last
     * one.
     *
     * It deliberately carries NO state of its own into the queue — not even whether the line was
     * already flagged as manual. `processPick` reads that from the database at the moment it writes;
     * see the comment there for why a snapshot taken at tap time is the wrong source.
     */
    handlePick(purchaseItemId: string, pickedQty: number) {
      deps.setPickerOpen(false)
      enqueue(() => processPick(purchaseItemId, pickedQty))
    },
  }
}

export type CockpitActions = ReturnType<typeof createCockpitActions>
