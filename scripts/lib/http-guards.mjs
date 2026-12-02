import { Transform } from 'node:stream'

// Small decisions of scripts/serve.mjs, kept here as pure functions so they can be tested: serve.mjs
// starts a server the moment it is imported.

/** Largest request body the server reads, unless MAX_BODY_BYTES says otherwise (64 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024

/** Smaller answers are sent as they are: gzip would add header bytes and CPU for nothing. */
export const MIN_COMPRESS_BYTES = 1024

/** Thrown into a request body stream that grew past the limit. */
export class BodyTooLargeError extends Error {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    super(`Request body melebihi batas ${maxBytes} byte`)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * The body limit from the environment (MAX_BODY_BYTES): digits only and above zero, anything else
 * (unset, empty, "abc", "12abc", "0", "-5") falls back to the default.
 *
 * @param {string | undefined} raw
 * @returns {number}
 */
export function parseMaxBodyBytes(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return DEFAULT_MAX_BODY_BYTES
  const parsed = Number(text)
  return parsed > 0 ? parsed : DEFAULT_MAX_BODY_BYTES
}

/**
 * True when the Content-Length header already says the body is over the limit, so the request can be
 * refused before a single byte is read. A missing or unreadable header is NOT an answer here (a
 * chunked upload has none): the byte limiter below counts what really arrives.
 *
 * @param {string | undefined} contentLength
 * @param {number} maxBytes
 * @returns {boolean}
 */
export function declaredBodyTooLarge(contentLength, maxBytes) {
  if (contentLength === undefined || contentLength === '') return false
  const declared = Number(contentLength)
  return Number.isFinite(declared) && declared > maxBytes
}

/**
 * A stream that passes bytes through and fails with BodyTooLargeError once more than `maxBytes`
 * went by. Counts what arrives, so it also stops a body that lied about its Content-Length or sent
 * none.
 *
 * @param {number} maxBytes
 * @returns {Transform}
 */
export function createByteLimiter(maxBytes) {
  let seen = 0
  return new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length
      if (seen > maxBytes) callback(new BodyTooLargeError(maxBytes))
      else callback(null, chunk)
    },
  })
}

/**
 * The URL path with its percent-escapes decoded, or null when it is malformed ("%zz", "%E0%A4%A").
 * The caller answers 400 for null; decodeURIComponent itself would throw.
 *
 * @param {string} pathname
 * @returns {string | null}
 */
export function safeDecodePath(pathname) {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

/**
 * Whether an Accept-Encoding header allows gzip. An explicit "gzip" decides (q=0 refuses it);
 * otherwise "*" with a quality above zero allows it.
 *
 * @param {string | undefined} header
 * @returns {boolean}
 */
export function acceptsGzip(header) {
  if (typeof header !== 'string') return false
  let star = false
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    const qParam = params.map((param) => param.trim()).find((param) => param.startsWith('q='))
    const accepted = (qParam === undefined ? 1 : Number(qParam.slice(2))) > 0
    if (name === 'gzip') return accepted
    if (name === '*' && accepted) star = true
  }
  return star
}

// Text-like types only. Images, fonts and archives are already compressed, and a server-sent
// event stream must not be buffered by a compressor.
const COMPRESSIBLE =
  /^(text\/(?!event-stream)|application\/(json|javascript|x-ndjson|manifest\+json|xml)|image\/svg\+xml)/i

/**
 * @param {string | null | undefined} contentType
 * @returns {boolean}
 */
export function isCompressibleType(contentType) {
  return typeof contentType === 'string' && COMPRESSIBLE.test(contentType.trim())
}

/**
 * Whether a response should be gzip-compressed: a successful answer of a text-like type that the
 * client accepts compressed and that nobody compressed yet.
 *
 * @param {{
 *   status: number,
 *   contentType: string | null | undefined,
 *   contentEncoding: string | null | undefined,
 *   acceptEncoding: string | undefined,
 * }} input
 * @returns {boolean}
 */
export function shouldCompress({ status, contentType, contentEncoding, acceptEncoding }) {
  if (status !== 200) return false
  if (contentEncoding) return false
  return isCompressibleType(contentType) && acceptsGzip(acceptEncoding)
}
