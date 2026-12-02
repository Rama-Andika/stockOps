import { randomBytes } from 'node:crypto'

/**
 * Request ids: "20261125-101530-k7q2m", the local time of the request (the TZ of the process) and
 * five random characters. Plain JavaScript with no dependencies because scripts/serve.mjs loads
 * it, and it ships in the release package next to serve.mjs.
 */

/** 31 characters without the look-alikes i, l, o, 0 and 1, so an id read aloud is typed right. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

export const REQUEST_ID_PATTERN = /^\d{8}-\d{6}-[a-hjkmnp-z2-9]{5}$/

function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * @param {Date} [date]
 * @returns {string}
 */
export function createRequestId(date = new Date()) {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  const clock = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  let suffix = ''
  for (const byte of randomBytes(5)) suffix += ALPHABET[byte % ALPHABET.length]
  return `${day}-${clock}-${suffix}`
}
