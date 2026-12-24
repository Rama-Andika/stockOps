import { useMemo, type RefObject } from 'react'
import type { useSessionData } from '~/features/receiving/hooks/use-session-data'
import { sessionLineRowHeight } from '~/features/receiving/row-heights'
import { formatQty } from '~/core/format'
import { Badge, Card, EmptyState } from '~/ui/primitives'
import { ScrollContainerProvider } from '~/ui/virtual/scroll-container'
import { VirtualList } from '~/ui/virtual/virtual-list'

type SessionData = ReturnType<typeof useSessionData>

/** Every line of the session. A read-only session shows the same list, but not tappable. */
export function SessionLineList({
  lines,
  items,
  purchaseItemMap,
  unitMap,
  overLineIds,
  editable,
  scrollRef,
  onSelect,
  isTransfer = false,
  nothingReceived = false,
}: Pick<SessionData, 'lines' | 'items' | 'purchaseItemMap' | 'unitMap' | 'overLineIds'> & {
  editable: boolean
  isTransfer?: boolean
  nothingReceived?: boolean
  /** The element that scrolls the list, so that only the rows on screen are rendered. */
  scrollRef: RefObject<HTMLDivElement | null>
  onSelect: (lineId: string) => void
}) {
  /**
   * The session's lines, each carrying the one fact outside the line itself that decides how tall
   * its row is: whether the PO line could be resolved, which is what renders the "Dipesan N" line.
   *
   * It is bundled into the array rather than read from a closure because the identity of the array
   * handed to `VirtualList` is the ONLY thing that invalidates its measurements — see the contract
   * on `rows` in ui/virtual/virtual-list.tsx. `purchaseItems` is loaded from `session.purchaseId`
   * while `lines` is loaded from `sessionId`, so the map arrives a Dexie round AFTER the lines:
   * without this, every row is measured while the map is still empty, and the "Dipesan" line that
   * appears a moment later is clipped by the height those measurements fixed. A pull that calls
   * `replacePurchases` can reopen the same gap at any time.
   */
  const lineRows = useMemo(
    () =>
      lines.map((line) => ({
        line,
        hasOrderedLine: purchaseItemMap.has(line.purchaseItemId),
      })),
    [lines, purchaseItemMap],
  )

  return (
    <ScrollContainerProvider value={scrollRef}>
      <Card title={`Item dalam sesi (${lines.length})`}>
        {editable ? (
          <p className="mb-1 text-sm text-fg-subtle">
            Ketuk item untuk mengubah qty atau menghapus.
          </p>
        ) : null}
        {/* The empty state is outside the list: a <p> directly inside <ul> is invalid markup, and
            VirtualList owns the <ul>. */}
        {lines.length === 0 ? (
          <EmptyState>
            {nothingReceived
              ? 'Tidak ada barang diterima.'
              : 'Belum ada item. Scan barcode untuk menambah.'}
          </EmptyState>
        ) : (
          /* Windowed: the server accepts up to 5000 lines in one session (MAX_SESSION_LINES), and
             a scan session that long is exactly the one running on the weakest device at the end of
             a shift.

             Height is computed from the row's own data, never measured — the code line grows to two
             lines when the conversion factor was not found, and the "Dipesan" line exists only when
             the PO line could be resolved. Both of those inputs live in `lineRows` rather than in a
             closure, because that array's identity is what invalidates the measurements. See
             features/receiving/row-heights.ts. */
          <VirtualList
            as="ul"
            rows={lineRows}
            label="Item dalam sesi"
            getKey={(row) => row.line.lineId}
            rowHeight={(row) =>
              sessionLineRowHeight({
                convFound: row.line.convFound,
                hasOrderedLine: row.hasOrderedLine,
              })
            }
            rowClassName="border-b border-line-soft"
            renderRow={({ line }) => {
              const purchaseItem = purchaseItemMap.get(line.purchaseItemId)
              const item = items[line.itemMasterId]
              const isOver = overLineIds.has(line.lineId)
              return (
                <button
                  type="button"
                  className="touch-target h-full w-full overflow-hidden py-3 text-left"
                  disabled={!editable}
                  onClick={() => onSelect(line.lineId)}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="line-clamp-2 font-semibold leading-6 text-fg">
                        {item?.name ?? line.itemMasterId}
                      </p>
                      {/* The clamp follows the height branch exactly: a second line is only
                          BUDGETED when the conversion note is appended, so allowing one anywhere
                          else would let it be cut in half by `overflow-hidden`. `truncate` is also
                          the better failure here — an ellipsis says the text continues, half a
                          second line just looks broken. */}
                      <p
                        className={`${line.convFound ? 'truncate' : 'line-clamp-2'} text-sm leading-5 text-fg-subtle`}
                      >
                        {item?.code ?? '-'} • {formatQty(line.qty)}{' '}
                        {unitMap.get(line.uomPurchaseId) ?? line.uomPurchaseId}
                        {line.convFound ? '' : ' • konversi tidak ditemukan (faktor 1)'}
                      </p>
                      <p className="truncate text-sm leading-5 tabular-nums text-fg-subtle">
                        = {formatQty(line.qty * line.convQty)}{' '}
                        {unitMap.get(line.uomId) ?? line.uomId}
                      </p>
                      {purchaseItem ? (
                        <p className="truncate text-sm leading-5 tabular-nums text-fg-muted">
                          {isTransfer ? 'Dikirim' : 'Dipesan'} {formatQty(purchaseItem.qty)}{' '}
                          {unitMap.get(purchaseItem.uomId) ?? ''}
                        </p>
                      ) : null}
                    </div>
                    {/* Stacked, not side by side: a line can be both over-received and partly
                        manual, and at 360px two badges in a row push the item name into a third
                        line of wrapping. */}
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {isOver ? (
                        <Badge tone="danger">{isTransfer ? 'Lebih' : 'Over-receive'}</Badge>
                      ) : null}
                      {line.pickedManually ? <Badge tone="neutral">Manual</Badge> : null}
                    </div>
                  </div>
                </button>
              )
            }}
          />
        )}
      </Card>
    </ScrollContainerProvider>
  )
}
