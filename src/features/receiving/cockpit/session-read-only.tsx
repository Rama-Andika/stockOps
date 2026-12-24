import { Link } from '@tanstack/react-router'
import { AlertTriangle, Check, Clock } from 'lucide-react'
import type { ReactNode } from 'react'
import type { LocalSession } from '~/data/local-db'
import { HoldDeleteAction } from '~/features/receiving/cockpit/hold-delete-action'
import { ownerName } from '~/features/receiving/logic/session-owner'
import {
  LOCATION_FORBIDDEN_CODE,
  SESSION_STATUS,
  TRANSFER_BLOCKED_CODE,
} from '~/core/contracts/constants'
import { formatQty } from '~/core/format'
import { Card } from '~/ui/primitives'

/**
 * What the scan screen shows when the session cannot be edited: it is no longer RUNNING, it
 * belongs to somebody else, or its owner lost access to the PO's location.
 */

const BANNER_STYLES = {
  warn: 'border-warn bg-warn-wash/40',
  danger: 'border-danger-line bg-danger-wash/40',
  ok: 'border-ok bg-ok-wash/40',
} as const

/** Wash-tinted status banner used across read-only cockpit states so alerts stay calm and readable. */
function StatusBanner({
  tone,
  icon = 'alert',
  children,
}: {
  tone: keyof typeof BANNER_STYLES
  icon?: 'alert' | 'clock' | 'check'
  children: ReactNode
}) {
  const Icon = icon === 'check' ? Check : icon === 'clock' ? Clock : AlertTriangle
  const iconColor =
    tone === 'danger' ? 'text-danger-soft' : tone === 'ok' ? 'text-ok-bright' : 'text-warn-text'
  return (
    <div
      role="status"
      className={`flex items-start gap-2.5 rounded-xl border p-3 text-sm text-fg-soft ${BANNER_STYLES[tone]}`}
    >
      <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${iconColor}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

interface ReadOnlyProps {
  session: LocalSession
  isOwner: boolean
  hasLocationAccess: boolean
}

/**
 * Why the session is locked or what happened to it. They sit at the top of the screen so the
 * operator sees it without scrolling past the item list first.
 */
export function ReadOnlyBanners({
  session,
  isOwner,
  hasLocationAccess,
  hasLineBadges,
}: ReadOnlyProps & {
  /** Whether at least one line in the list carries the over-receive badge. */
  hasLineBadges: boolean
}) {
  return (
    <>
      {/* The sentence deliberately says nothing about SENDING. Sending is a device-level action
          by design — pressing Kirim pushes the whole outbox, a colleague's finalized documents
          included — so "only the owner can send" would be false, and on a PENDING document it
          would sit directly above the notice below that says the opposite. */}
      {isOwner ? null : (
        <StatusBanner tone="warn">
          <p>
            Dokumen milik <span className="font-bold text-fg">{ownerName(session)}</span> — hanya
            bisa dilihat.
            {session.status === SESSION_STATUS.RUNNING
              ? ' Scan dan penyelesaian dokumen ini hanya bisa dilakukan oleh pemiliknya.'
              : ' Dokumen ini sudah difinalisasi, jadi tidak bisa diubah oleh siapa pun.'}
          </p>
        </StatusBanner>
      )}

      {session.status === SESSION_STATUS.RUNNING && isOwner && !hasLocationAccess ? (
        <StatusBanner tone="warn">
          <p>
            Kamu tidak lagi punya akses ke lokasi {session.kind === 'TRANSFER' ? 'dokumen' : 'PO'}{' '}
            ini, jadi sesi ini hanya bisa dilihat. Hubungi admin bila akses perlu dikembalikan, atau
            buang sesi ini dari perangkat.
          </p>
        </StatusBanner>
      ) : null}

      {session.status === SESSION_STATUS.PENDING || session.status === SESSION_STATUS.FAILED ? (
        session.status === SESSION_STATUS.FAILED && session.lastError ? (
          <StatusBanner tone="danger">
            <p className="font-bold text-danger-soft">{session.lastError}</p>
            <p className="mt-1 text-fg-muted">
              Dokumen ini belum terkirim. Pengiriman berlaku untuk semua dokumen sekaligus.
            </p>
          </StatusBanner>
        ) : (
          <StatusBanner tone="warn" icon="clock">
            <p>Dokumen ini belum terkirim. Pengiriman berlaku untuk semua dokumen sekaligus.</p>
          </StatusBanner>
        )
      ) : null}

      {session.status === SESSION_STATUS.REJECTED ? (
        <StatusBanner tone="danger">
          <p>
            <span className="font-bold text-danger-soft">Sesi ditolak server: </span>
            {session.lastError ?? 'Dokumen tidak dapat diterima.'}
          </p>
        </StatusBanner>
      ) : null}

      {session.status === SESSION_STATUS.SYNCED ? (
        <StatusBanner tone="ok" icon="check">
          <p>
            Tersinkron sebagai <span className="font-bold text-fg">{session.number}</span>. Dokumen
            bersifat baca-saja di perangkat.
          </p>
        </StatusBanner>
      ) : null}

      {/* The server flagged this document, but its per-item figures are not on this device
          (synced before `serverExcess` existed, or a replay whose memo could not be parsed), so
          no line can carry a badge. Without this the operator would see nothing at all here while
          the receiving list says the document is over — one document, two answers.

          This screen and the receiving list are the ONLY two places that need it. The review
          screen cannot: it returns early for any status other than RUNNING (so that a finalized
          session cannot walk back in and send again), and `overReceive` is written by
          `markSynced` together with status SYNCED — so a document that needs this message can
          never reach that screen's body. */}
      {session.overReceive && !hasLineBadges ? (
        <StatusBanner tone="warn">
          <p>
            Kelebihan terima {formatQty(session.excessTotal)} —{' '}
            {session.kind === 'TRANSFER'
              ? 'sudah dibuatkan dokumen tambahan.'
              : 'menunggu persetujuan admin.'}
          </p>
        </StatusBanner>
      ) : null}
    </>
  )
}

/** The paperwork of a finalized document, read-only. A transfer has only the operator's note. */
export function VendorDocumentCard({ session }: { session: LocalSession }) {
  const isTransfer = session.kind === 'TRANSFER'
  return (
    <Card title={isTransfer ? 'Dokumen Transfer' : 'Dokumen Vendor'}>
      <dl className="divide-y divide-line-soft text-sm">
        {isTransfer ? (
          <div className="flex items-center justify-between gap-3 py-2 first:pt-0">
            <dt className="shrink-0 text-fg-subtle">Catatan</dt>
            <dd className="min-w-0 font-semibold text-fg">{session.transferNote || '-'}</dd>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 py-2 first:pt-0">
              <dt className="text-fg-subtle">Nomor Invoice</dt>
              <dd className="font-semibold text-fg tabular-nums">{session.invoiceNumber || '-'}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-fg-subtle">Surat Jalan / DO</dt>
              <dd className="font-semibold text-fg tabular-nums">{session.doNumber || '-'}</dd>
            </div>
          </>
        )}
        {session.receiveDate ? (
          <div className="flex items-center justify-between gap-3 py-2">
            <dt className="text-fg-subtle">Tanggal Terima</dt>
            <dd className="font-medium text-fg tabular-nums">{session.receiveDate}</dd>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-3 py-2 last:pb-0">
          <dt className="shrink-0 text-fg-subtle">ID Sesi</dt>
          <dd className="min-w-0 truncate font-mono text-xs text-fg-muted">{session.sessionId}</dd>
        </div>
      </dl>
    </Card>
  )
}

/** What can still be done with a read-only session. Every delete here is for the owner only. */
export function ReadOnlyActions({
  session,
  isOwner,
  hasLocationAccess,
  onDiscard,
}: ReadOnlyProps & { onDiscard: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      {session.status === SESSION_STATUS.RUNNING && isOwner && !hasLocationAccess ? (
        <HoldDeleteAction
          label="Buang sesi dari perangkat"
          confirmLabel="Tahan terus… sesi akan dibuang"
          onConfirm={onDiscard}
        />
      ) : null}
      {session.status === SESSION_STATUS.PENDING || session.status === SESSION_STATUS.FAILED ? (
        <>
          {/* No per-document send button here. The one that used to sit on this spot called
              sync(), which pushes the WHOLE outbox — so a button next to one document was
              sending all of them. Sending is a device-level action, and it lives on the screen
              that shows every document's state. */}
          <Link
            to="/sessions"
            className="touch-target flex w-full items-center justify-center rounded-lg bg-control font-semibold text-fg transition hover:bg-control-off"
          >
            Buka daftar Penerimaan
          </Link>
          {/* Temporary refusals that may never clear: the owner can give up on them. */}
          {session.status === SESSION_STATUS.FAILED &&
          (session.failureCode === LOCATION_FORBIDDEN_CODE ||
            session.failureCode === TRANSFER_BLOCKED_CODE) &&
          isOwner ? (
            <HoldDeleteAction
              className="border-t border-line-soft "
              label="Buang sesi dari perangkat"
              confirmLabel="Tahan terus… sesi akan dibuang"
              onConfirm={onDiscard}
            />
          ) : null}
        </>
      ) : null}
      {session.status === SESSION_STATUS.REJECTED ? (
        /* Gated on OWNERSHIP, not just on "read-only". Every rejected session is read-only, so
           without this check the delete button also renders on a colleague's document: a second
           write path around the ownership rule, and the only one that destroys data, since
           `deleteSession` removes the session together with every scanned line. */
        isOwner ? (
          <HoldDeleteAction
            label="Hapus sesi dari perangkat"
            confirmLabel="Tahan terus… sesi akan dihapus"
            onConfirm={onDiscard}
          />
        ) : (
          <p className="text-sm text-fg-subtle">
            Hanya {ownerName(session)} yang bisa menghapus dokumen ini dari perangkat.
          </p>
        )
      ) : null}
    </div>
  )
}
