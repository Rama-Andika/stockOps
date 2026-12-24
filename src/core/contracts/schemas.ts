/**
 * Zod contracts for every server function and sync payload — the one place where the shape of
 * the wire is defined, so client and server cannot drift apart.
 *
 * Every bigint column crosses as a string, never a number: these IDs are larger than
 * JavaScript can represent exactly, and JSON would quietly round them. `bigintString` below
 * is what enforces it.
 */

import { z } from 'zod'
import {
  MAX_PUSH_SESSIONS,
  MAX_SESSION_LINES,
  TRANSFER_NOTE_MAX_LENGTH,
} from '~/core/contracts/constants'

export const bigintString = z.string().trim().regex(/^\d+$/, 'harus berupa string angka (bigint)')

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export const loginInputSchema = z.object({
  loginId: z.string().trim().min(1, 'ID wajib diisi').max(20),
  password: z.string().min(1, 'Password wajib diisi').max(64),
  deviceId: z.string().trim().min(1).max(64),
})

export const userIdentitySchema = z.object({
  userId: bigintString,
  loginId: z.string(),
  fullName: z.string(),
  companyId: bigintString,
})

export const loginResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    user: userIdentitySchema,
    fingerprint: z.string(),
    serverTime: z.string(),
    sessionTtlDays: z.number().int().positive(),
    // Locations this user may work in, sorted. Optional: a server older than this field omits it,
    // and the device then keeps whatever list it already had.
    locationIds: z.array(bigintString).optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['INVALID_CREDENTIALS', 'SERVER_ERROR', 'RATE_LIMITED']),
    message: z.string(),
  }),
])

export type LoginResult = z.infer<typeof loginResultSchema>

export const credentialFingerprintSchema = z.object({
  userId: bigintString,
  loginId: z.string(),
  fingerprint: z.string(),
})

export type CredentialFingerprint = z.infer<typeof credentialFingerprintSchema>

export const checkCredentialsInputSchema = z.object({
  credentials: z.array(credentialFingerprintSchema).max(500),
})

export const checkCredentialsResultSchema = z.object({
  revoked: z.array(
    z.object({
      userId: bigintString,
      reason: z.enum(['CHANGED', 'MISSING']),
    }),
  ),
  // Per user whose credential is still valid: the locations they may work in. Optional for the
  // same reason as `locationIds` above.
  access: z
    .array(z.object({ userId: bigintString, locationIds: z.array(bigintString) }))
    .optional(),
})

export type CheckCredentialsResult = z.infer<typeof checkCredentialsResultSchema>

/* ------------------------------------------------------------------ */
/* Pull (download master data & PO)                                    */
/* ------------------------------------------------------------------ */

export const PULL_KINDS = [
  'purchases',
  'purchaseItems',
  'items',
  'units',
  'vendors',
  'vendorItems',
  'locations',
  'transfers',
  'transferItems',
] as const

export type PullKind = (typeof PULL_KINDS)[number]

export const pullInputSchema = z.object({
  kind: z.enum(PULL_KINDS),
  offset: z.number().int().min(0),
  limit: z.number().int().min(1).max(2000),
  // Keyset paging: the key of the last row the device already has. Absent = the first chunk (or an
  // older device that pages by `offset`). Digits only, like every id on the wire.
  after: bigintString.optional(),
  // Device authentication: fingerprints of every user cached on the device.
  credentials: z.array(credentialFingerprintSchema).max(500).default([]),
})

export type PullInput = z.infer<typeof pullInputSchema>

/**
 * Shapes of the rows a pull delivers, checked on the device BEFORE anything is swapped into Dexie.
 *
 * Ids are plain strings here, NOT `bigintString`: a NULL column reaches the device as '' (see `str`
 * in pull-service.ts), and one PO with a NULL vendor_id in the ERP must not make the whole download
 * fail. What this check catches is a different thing: a server of another version that sends a row
 * without a field, or with a field of another type, which would otherwise be stored as it is and
 * break a screen later. Extra fields are dropped. A nullable field is exactly one that `mapRow`
 * sends as null, and it is always present.
 */
const pulledId = z.string()

export const purchaseRowSchema = z.object({
  purchaseId: pulledId,
  number: z.string().nullable(),
  status: z.string().nullable(),
  vendorId: pulledId,
  vendorName: z.string(),
  locationId: pulledId,
  userId: pulledId,
  companyId: pulledId,
  purchDate: z.string().nullable(),
  totalAmount: z.string(),
})

export const purchaseItemRowSchema = z.object({
  purchaseItemId: pulledId,
  purchaseId: pulledId,
  itemMasterId: pulledId,
  qty: z.string(),
  uomId: pulledId,
  receivedQty: z.string(),
})

export const itemRowSchema = z.object({
  itemMasterId: pulledId,
  code: z.string().nullable(),
  barcode: z.string().nullable(),
  barcode2: z.string().nullable(),
  barcode3: z.string().nullable(),
  name: z.string(),
  uomStockId: pulledId,
  uomPurchaseId: pulledId,
})

export const unitRowSchema = z.object({
  uomId: pulledId,
  unit: z.string(),
})

export const vendorRowSchema = z.object({
  vendorId: pulledId,
  code: z.string().nullable(),
  name: z.string(),
  dueDate: z.string().nullable(),
})

export const vendorItemRowSchema = z.object({
  vendorItemId: pulledId,
  vendorId: pulledId,
  itemMasterId: pulledId,
  uomPurchase: pulledId,
  convQty: z.string(),
})

export const locationRowSchema = z.object({
  locationId: pulledId,
  name: z.string(),
})

/** A transfer on its way to one of the device's locations. */
export const transferRowSchema = z.object({
  transferId: pulledId,
  number: z.string().nullable(),
  transferDate: z.string().nullable(),
  /** Destination: the location whose users may receive it. */
  locationId: pulledId,
  fromLocationName: z.string(),
  /** True when the ERP has no matching transit stock: shown, but it cannot be received. */
  locked: z.boolean(),
})

export const transferItemRowSchema = z.object({
  transferItemId: pulledId,
  transferId: pulledId,
  itemMasterId: pulledId,
  qty: z.string(),
  /** The item's stock unit: a transfer line has no unit of its own. */
  uomId: pulledId,
})

export type TransferRow = z.infer<typeof transferRowSchema>
export type TransferItemRow = z.infer<typeof transferItemRowSchema>

export const pullCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

export type PullCell = z.infer<typeof pullCellSchema>

export const pullResultSchema = z.object({
  kind: z.enum(PULL_KINDS),
  offset: z.number().int().min(0),
  nextOffset: z.number().int().min(0).nullable(),
  // Key of the last row of this chunk when more chunks follow, `null` when this was the last one.
  // Absent from a server older than this field, which is how a device knows to keep using `offset`.
  nextAfter: bigintString.nullable().optional(),
  total: z.number().int().min(0),
  // Rows stay generic: pulled tables differ in shape, so values are only constrained to
  // serializable primitives — with every bigint already converted to a string.
  rows: z.array(z.record(z.string(), pullCellSchema)),
  pulledAt: z.string(),
})

export type PullResult = z.infer<typeof pullResultSchema>

/* ------------------------------------------------------------------ */
/* Push (receiving session synchronization)                            */
/* ------------------------------------------------------------------ */

export const receiveLineInputSchema = z.object({
  clientLineId: z.string().min(1).max(64),
  purchaseItemId: bigintString,
  itemMasterId: bigintString,
  qty: z.number().positive('qty harus > 0'),
  uomPurchaseId: bigintString,
  uomId: bigintString,
  convQty: z.number().positive(),
  convFound: z.boolean(),
  // Expiry date of the line, 'YYYY-MM-DD'. Three states that must stay apart: absent (an older
  // device), null (the operator left it empty on purpose) and a date. The shape is checked by
  // `resolveExpiredDateForWrite`, NOT here: a strict pattern would make one bad date refuse the
  // whole push, which holds every other session of the batch hostage.
  expiredDate: z.string().max(32).nullish(),
})

export const receiveSessionInputSchema = z.object({
  sessionId: z.string().trim().min(8).max(64),
  deviceId: z.string().trim().min(1).max(64),
  userId: bigintString,
  purchaseId: bigintString,
  // vendorId/locationId/companyId are kept for payload compatibility only:
  // the server reads them from the PO row and ignores these values.
  vendorId: bigintString,
  locationId: bigintString,
  companyId: bigintString,
  receiveDate: z.string().min(1),
  dueDate: z.string().nullish(),
  invoiceNumber: z.string().trim().min(1, 'Nomor invoice wajib').max(45),
  doNumber: z.string().trim().min(1, 'Nomor DO wajib').max(45),
  finalizedAt: z.string().min(1),
  items: z.array(receiveLineInputSchema).min(1, 'Minimal 1 item').max(MAX_SESSION_LINES),
})

export type ReceiveSessionInput = z.infer<typeof receiveSessionInputSchema>

export const pushInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(64),
  sessions: z.array(receiveSessionInputSchema).min(1).max(MAX_PUSH_SESSIONS),
  credentials: z.array(credentialFingerprintSchema).max(500).default([]),
})

export type PushInput = z.infer<typeof pushInputSchema>

/** Total qty of one item: what a transfer document listed, or what was scanned of it. */
const transferQtySchema = z.object({
  itemMasterId: bigintString,
  qty: z.number().positive('qty harus > 0'),
})

export const transferSessionInputSchema = z
  .object({
    sessionId: z.string().trim().min(8).max(64),
    deviceId: z.string().trim().min(1).max(64),
    userId: bigintString,
    transferId: bigintString,
    receiveDate: z.string().min(1),
    finalizedAt: z.string().min(1),
    note: z.string().max(TRANSFER_NOTE_MAX_LENGTH),
    // What the document listed when the operator confirmed. The server refuses the session when the
    // document no longer matches it.
    expected: z.array(transferQtySchema).min(1).max(MAX_SESSION_LINES),
    lines: z
      .array(transferQtySchema.extend({ clientLineId: z.string().min(1).max(64) }))
      .max(MAX_SESSION_LINES),
    // Set when the operator confirmed that nothing at all arrived. Only then may `lines` be empty:
    // the whole document goes back as a return, so an empty list must never happen by accident.
    nothingReceived: z.boolean().optional(),
  })
  .refine((session) => session.lines.length > 0 || session.nothingReceived === true, {
    message: 'Minimal 1 item',
    path: ['lines'],
  })
  .refine((session) => !session.nothingReceived || session.lines.length === 0, {
    message: 'Penanda tidak ada barang tidak cocok dengan isi sesi',
    path: ['nothingReceived'],
  })
  .refine((session) => !session.nothingReceived || session.note.trim() !== '', {
    message: 'Alasan wajib diisi',
    path: ['note'],
  })

export type TransferSessionInput = z.infer<typeof transferSessionInputSchema>

export const transferPushInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(64),
  sessions: z.array(transferSessionInputSchema).min(1).max(MAX_PUSH_SESSIONS),
  credentials: z.array(credentialFingerprintSchema).max(500).default([]),
})

export type TransferPushInput = z.infer<typeof transferPushInputSchema>

export const syncLineResultSchema = z.object({
  clientLineId: z.string(),
  // A PO line id (digits), or for a transfer the local key `<transferId>:<itemMasterId>`.
  purchaseItemId: z.string(),
  orderedQty: z.number(),
  previousQty: z.number(),
  sessionQty: z.number(),
  newTotal: z.number(),
  overReceive: z.boolean(),
  excess: z.number(),
  memo: z.string().nullish(),
})

export const syncSessionResultSchema = z.object({
  sessionId: z.string(),
  status: z.enum(['SYNCED', 'FAILED']),
  receiveId: bigintString.nullish(),
  number: z.string().nullish(),
  overReceive: z.boolean(),
  excessTotal: z.number(),
  lines: z.array(syncLineResultSchema),
  code: z
    .enum([
      'OK',
      'IDEMPOTENT_REPLAY',
      'PURCHASE_NOT_FOUND',
      'PURCHASE_NOT_CHECKED',
      'VALIDATION',
      'SERVER_ERROR',
      'UNAUTHORIZED',
      'LOCATION_FORBIDDEN',
      'TRANSFER_NOT_FOUND',
      'TRANSFER_CLOSED',
      'TRANSFER_CHANGED',
      'TRANSFER_BLOCKED',
      'SCHEMA_NOT_READY',
      'DOCUMENT_DELETED',
      'DOCUMENT_CANCELED',
    ])
    .optional(),
  message: z.string().nullish(),
})

export type SyncSessionResult = z.infer<typeof syncSessionResultSchema>

export const pushResultSchema = z.object({
  results: z.array(syncSessionResultSchema),
  revoked: checkCredentialsResultSchema.shape.revoked,
  serverTime: z.string(),
  /**
   * Id of the server request that handled this push; every server log line of the push carries
   * it. Optional on purpose: a server older than this field does not send it, and a device older
   * than this field ignores it.
   */
  requestId: z.string().optional(),
})

export type PushResult = z.infer<typeof pushResultSchema>

/* ------------------------------------------------------------------ */
/* Admin worklist (for verification & demo)                            */
/* ------------------------------------------------------------------ */

export const overReceiveWorklistInputSchema = z.object({
  limit: z.number().int().min(1).max(200).default(50),
  credentials: z.array(credentialFingerprintSchema).max(500).default([]),
})

export const overReceiveWorklistRowSchema = z.object({
  receiveId: bigintString,
  number: z.string().nullish(),
  receiveItemId: bigintString,
  purchaseId: bigintString,
  purchaseNumber: z.string().nullish(),
  vendorName: z.string(),
  itemMasterId: bigintString,
  itemName: z.string(),
  orderedQty: z.number(),
  newTotal: z.number(),
  excess: z.number(),
  memo: z.string(),
})

export type OverReceiveWorklistRow = z.infer<typeof overReceiveWorklistRowSchema>

/* ------------------------------------------------------------------ */
/* Error reports from the browser                                      */
/* ------------------------------------------------------------------ */

/** Longest text of each field. The browser cuts to these before sending; the schema refuses more. */
export const CLIENT_ERROR_LIMITS = {
  name: 100,
  message: 500,
  route: 300,
  stack: 2000,
  userAgent: 300,
} as const

export const clientErrorInputSchema = z.object({
  credentials: z.array(credentialFingerprintSchema).max(500).default([]),
  origin: z.enum(['error', 'unhandledrejection']),
  name: z.string().max(CLIENT_ERROR_LIMITS.name),
  message: z.string().max(CLIENT_ERROR_LIMITS.message),
  route: z.string().max(CLIENT_ERROR_LIMITS.route),
  stack: z.string().max(CLIENT_ERROR_LIMITS.stack).optional(),
  userAgent: z.string().max(CLIENT_ERROR_LIMITS.userAgent).optional(),
})

export type ClientErrorInput = z.infer<typeof clientErrorInputSchema>
