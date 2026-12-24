// Simple production server for StockOps (SPA + server functions).
//
// According to TanStack Start SPA mode design:
// - static assets & SPA shell are served from dist/client
// - /_serverFn/* and /api/* requests are forwarded to the build fetch handler
// - supports subpaths (e.g. /stockops-unclejo/, /stockops-coco/) seamlessly
//
// Run: npm run build && npm start

import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { stat, readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createGzip, gzip } from 'node:zlib'
import { normalizeBasePath } from './lib/base-path.mjs'
import {
  BodyTooLargeError,
  MIN_COMPRESS_BYTES,
  createByteLimiter,
  declaredBodyTooLarge,
  parseMaxBodyBytes,
  safeDecodePath,
  shouldCompress,
} from './lib/http-guards.mjs'
import { loadAppEnv } from './lib/load-env.mjs'
import { startPdtColumns } from './lib/pdt-columns.mjs'
import { createRequestId } from './lib/request-id.mjs'

const gzipAsync = promisify(gzip)

// Load environment according to mode (supports staging, production, or default server env)
const { mode } = loadAppEnv()

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
const clientDir = join(rootDir, 'dist', 'client')
const serverEntry = pathToFileURL(join(rootDir, 'dist', 'server', 'server.js')).href
const port = Number.parseInt(process.env.PORT ?? '3000', 10)
// Largest request body this server reads (bytes). The login endpoint needs no authentication, and
// the Zod `max(...)` limits only apply after the whole body is read, so the limit has to be here.
const maxBodyBytes = parseMaxBodyBytes(process.env.MAX_BODY_BYTES)

// Base path detection: from environment variable STOCKOPS_BASE_PATH,
// or auto-detected from dist/client/sw.js if stamped during build.
let basePath = normalizeBasePath(process.env.STOCKOPS_BASE_PATH)
if (basePath === '/') {
  try {
    const swContent = await readFile(join(clientDir, 'sw.js'), 'utf8')
    const match = swContent.match(/const BASE_PATH = ("[^"]+"|'[^']+')/)
    if (match?.[1]) {
      const detected = JSON.parse(match[1])
      if (detected && detected !== '/') {
        basePath = normalizeBasePath(detected)
      }
    }
  } catch {
    // Dist not yet built or sw.js unreadable; stay with '/'
  }
}

// This script is the production entry point: enable the production checks in
// src/server/env.ts (secrets and DB credentials must be explicitly configured).
process.env.NODE_ENV ??= 'production'

// Optional HTTPS (strongly recommended for PDT devices). Browsers only expose service
// workers and crypto.subtle on https:// or localhost, so plain http://<LAN-IP> cannot
// log in or work offline. Set both variables in the shell or in one of the env files that
// loadAppEnv() read above (a value already set in the shell wins).
const tlsCertFile = process.env.TLS_CERT_FILE?.trim()
const tlsKeyFile = process.env.TLS_KEY_FILE?.trim()
const useTls = Boolean(tlsCertFile && tlsKeyFile)
const protocol = useTls ? 'https' : 'http'

// Fail closed on a half-configured TLS setup: silently falling back to http would leave
// the operator believing https is active while PDT devices still cannot log in.
if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
  console.error(
    '[serve] TLS_CERT_FILE dan TLS_KEY_FILE harus diisi bersamaan (hanya satu yang terisi).',
  )
  console.error('[serve] Isi keduanya untuk https, atau kosongkan keduanya untuk http.')
  process.exit(1)
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

let handlerPromise
function getHandler() {
  handlerPromise ??= import(serverEntry)
  return handlerPromise
}

// One AsyncLocalStorage shared with the bundled server code (src/server/logging/log-context.ts):
// every log line written while a request runs carries that request's id.
const logContextKey = Symbol.for('stockops.logContext')
const logContext = (globalThis[logContextKey] ??= new AsyncLocalStorage())

/** Adds a token to the Vary header without dropping what the server bundle already put there. */
function addVary(res, token) {
  const current = res.getHeader('vary')
  if (!current) {
    res.setHeader('Vary', token)
    return
  }
  const text = String(current)
  if (
    !text
      .toLowerCase()
      .split(',')
      .some((part) => part.trim() === token.toLowerCase())
  ) {
    res.setHeader('Vary', `${text}, ${token}`)
  }
}

/** Hands a request to the server bundle, labelled with an id that its log lines carry. */
async function forwardToServer(req, res) {
  // Refused before a byte is read when the client already says the body is too large.
  if (declaredBodyTooLarge(req.headers['content-length'], maxBodyBytes)) {
    res.statusCode = 413
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('Payload terlalu besar')
    return
  }
  const mod = await getHandler()
  const requestId = createRequestId()
  // Set before the call, so the id is also on the 500 answer when the bundle throws.
  res.setHeader('X-Request-Id', requestId)
  const response = await logContext.run({ reqId: requestId }, () =>
    mod.default.fetch(toWebRequest(req)),
  )
  await sendWebResponse(req, res, response)
}

function isServerRequest(pathname) {
  return (
    pathname.startsWith(`${basePath}_serverFn/`) ||
    pathname.startsWith(`${basePath}api/`) ||
    pathname.startsWith('/_serverFn/') ||
    pathname.startsWith('/api/')
  )
}

function toWebRequest(req) {
  const host = req.headers.host ?? `localhost:${port}`
  const url = `${protocol}://${host}${req.url ?? '/'}`
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    headers.set(key, Array.isArray(value) ? value.join(',') : value)
  }
  const method = req.method ?? 'GET'
  const hasBody = method !== 'GET' && method !== 'HEAD'
  return new Request(url, {
    method,
    headers,
    // Counts the bytes that really arrive, so a body that lied about (or left out) its
    // Content-Length is stopped too.
    body: hasBody ? Readable.toWeb(req.pipe(createByteLimiter(maxBodyBytes))) : undefined,
    duplex: hasBody ? 'half' : undefined,
  })
}

/**
 * Writes the bundle's answer. `pipeline` waits for the socket to drain (a 2 MB chunk of a download
 * no longer piles up in memory on a slow link) and ends cleanly when the client goes away halfway.
 * Text-like answers are gzip-compressed when the client accepts it: measured on this app, a chunk
 * of 500 items goes from 107 KB to 7 KB.
 */
async function sendWebResponse(req, res, response) {
  res.statusCode = response.status
  response.headers.forEach((value, key) => res.setHeader(key, value))
  if (!response.body) {
    res.end()
    return
  }
  const body = Readable.fromWeb(response.body)
  const compress = shouldCompress({
    status: response.status,
    contentType: response.headers.get('content-type'),
    contentEncoding: response.headers.get('content-encoding'),
    acceptEncoding: req.headers['accept-encoding'],
  })
  if (!compress) {
    await pipeline(body, res)
    return
  }
  // The length of the compressed body is not known up front.
  res.removeHeader('content-length')
  res.setHeader('Content-Encoding', 'gzip')
  addVary(res, 'Accept-Encoding')
  await pipeline(body, createGzip(), res)
}

// Compressed copies of static files, by file and size. dist/ does not change while the server runs
// (a new release is a new process), and there are a few dozen files, so this never grows large.
const gzipCache = new Map()
const GZIP_CACHE_LIMIT = 500

async function gzipped(filePath, data) {
  const key = `${filePath}:${data.length}`
  let packed = gzipCache.get(key)
  if (!packed) {
    packed = await gzipAsync(data)
    if (gzipCache.size >= GZIP_CACHE_LIMIT) gzipCache.clear()
    gzipCache.set(key, packed)
  }
  return packed
}

async function serveStatic(req, res, pathname) {
  const decoded = safeDecodePath(pathname)
  if (decoded === null) {
    res.statusCode = 400
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('Bad request')
    return
  }
  const safePath = normalize(decoded).replace(/^[/\\]+/, '')
  const candidate = resolve(join(clientDir, safePath))
  if (!candidate.startsWith(clientDir + sep) && candidate !== clientDir) {
    res.statusCode = 403
    res.end('Forbidden')
    return
  }

  let filePath = null
  try {
    const info = await stat(candidate)
    if (info.isFile()) {
      filePath = candidate
    } else if (info.isDirectory()) {
      const indexFile = join(candidate, 'index.html')
      try {
        const indexInfo = await stat(indexFile)
        if (indexInfo.isFile()) filePath = indexFile
      } catch {
        filePath = null
      }
    }
  } catch {
    filePath = null
  }

  // SPA fallback: any route that is not a static asset is served by the shell.
  if (!filePath) filePath = join(clientDir, '_shell.html')

  try {
    const data = await readFile(filePath)
    const contentType = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream'
    res.statusCode = 200
    res.setHeader('Content-Type', contentType)
    res.setHeader(
      'Cache-Control',
      filePath.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
    )
    const compress =
      data.length >= MIN_COMPRESS_BYTES &&
      shouldCompress({
        status: 200,
        contentType,
        contentEncoding: null,
        acceptEncoding: req.headers['accept-encoding'],
      })
    if (compress) {
      const packed = await gzipped(filePath, data)
      res.setHeader('Content-Encoding', 'gzip')
      res.setHeader('Content-Length', packed.length)
      addVary(res, 'Accept-Encoding')
      res.end(packed)
      return
    }
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end('Not found')
  }
}

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url ?? '/', `${protocol}://${req.headers.host ?? 'localhost'}`)
    const pathname = url.pathname

    // If running under a subpath (e.g. /stockops-unclejo/)
    if (basePath !== '/') {
      const subpathWithoutSlash = basePath.slice(0, -1)
      // Redirect exact subpath without trailing slash to trailing slash (e.g. /stockops-unclejo -> /stockops-unclejo/)
      if (pathname === subpathWithoutSlash) {
        res.statusCode = 301
        res.setHeader('Location', `${basePath}${url.search}`)
        res.end()
        return
      }

      // If the request starts with the base path
      if (pathname.startsWith(basePath)) {
        if (isServerRequest(pathname)) {
          await forwardToServer(req, res)
          return
        }
        // Static asset or SPA route under the subpath:
        // Strip the base path to locate files inside dist/client/
        const relativePath = pathname.slice(basePath.length)
        await serveStatic(req, res, relativePath)
        return
      }

      // Root path '/' redirects to the subpath
      if (pathname === '/') {
        res.statusCode = 301
        res.setHeader('Location', `${basePath}${url.search}`)
        res.end()
        return
      }

      // Allow server functions or existing static assets even if proxy stripped prefix
      if (isServerRequest(pathname)) {
        await forwardToServer(req, res)
        return
      }
      await serveStatic(req, res, pathname)
      return
    }

    // Standard root deployment (basePath === '/')
    if (isServerRequest(pathname)) {
      await forwardToServer(req, res)
      return
    }
    await serveStatic(req, res, pathname)
  } catch (error) {
    // Part of the answer may already be on the wire (a client that went away halfway through a
    // download): there is nothing left to say, and touching the headers would throw.
    if (res.headersSent) {
      res.destroy()
      return
    }
    // A body that grew past the limit while it was being read (no or false Content-Length).
    if (error instanceof BodyTooLargeError || error?.cause instanceof BodyTooLargeError) {
      res.statusCode = 413
      res.setHeader('Connection', 'close')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('Payload terlalu besar')
      return
    }
    // Details stay in the server log; the client only receives a generic message.
    // Never print the raw error: a database error can repeat SQL parameter values in it.
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message.split('\nparams:')[0]}`
        : typeof error
    console.error('[serve] request gagal:', detail)
    res.statusCode = 500
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('Internal error')
  }
}

const listener = (req, res) => {
  void handleRequest(req, res)
}

async function loadTlsOptions() {
  try {
    return { cert: await readFile(tlsCertFile), key: await readFile(tlsKeyFile) }
  } catch (error) {
    // Clear message instead of a raw stack trace; never fall back to http.
    const code = error && typeof error === 'object' && 'code' in error ? error.code : 'ERROR'
    console.error(`[serve] Gagal membaca file TLS (${code}).`)
    console.error(`[serve] TLS_CERT_FILE=${tlsCertFile}`)
    console.error(`[serve] TLS_KEY_FILE=${tlsKeyFile}`)
    console.error(
      '[serve] Periksa path, hak akses file, dan pastikan private key tidak terenkripsi (tanpa passphrase).',
    )
    process.exit(1)
  }
}

const server = useTls ? createHttpsServer(await loadTlsOptions(), listener) : createServer(listener)

// StockOps' own columns in the admin database, added before any device can connect. A failure does
// not stop the server: pushes are held on the devices until the columns exist.
await startPdtColumns()

server.listen(port, '0.0.0.0', () => {
  console.log(
    `StockOps [${mode}] berjalan di ${protocol}://localhost:${port}${basePath === '/' ? '' : basePath.slice(0, -1)}`,
  )
  if (basePath !== '/') {
    console.log(`[serve] Subpath aktif: ${basePath}`)
  }
  if (useTls) {
    console.log(
      `Akses dari PDT: https://<IP-komputer-ini>:${port}${basePath === '/' ? '' : basePath.slice(0, -1)}`,
    )
  } else {
    console.log(
      'PERINGATAN: mode http. PDT yang membuka http://<IP-LAN> tidak bisa login maupun bekerja offline.',
    )
    console.log('Isi TLS_CERT_FILE dan TLS_KEY_FILE untuk mengaktifkan https (lihat README).')
  }
})

// `docker stop` sends SIGTERM, and Node then ends at once. Write the lines the daily log file still
// holds first (src/server/logging/file-destination.ts sets the global once file logging has
// started; it is undefined before the first server request or when LOG_TO_FILE is off).
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    globalThis.__stockopsFileLogging?.flush()
    process.exit(0)
  })
}
