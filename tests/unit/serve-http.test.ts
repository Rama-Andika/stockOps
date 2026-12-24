import { type ChildProcess, spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The wiring of scripts/serve.mjs (compression, body limit, bad URLs) is only visible on a running
// server, and the script starts one the moment it is imported. So the test runs a COPY of it in a
// temporary folder with a tiny fake `dist/`: the script finds its root from its own location.

const BIG_JS = `${'console.log("stockops");'.repeat(300)}\n`
const BODY_LIMIT = 100

let root: string
let child: ChildProcess
let port: number

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

function waitUntilListening(proc: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('serve.mjs tidak mulai dalam 20 detik')),
      20_000,
    )
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (String(chunk).includes('berjalan di')) {
        clearTimeout(timer)
        resolve()
      }
    })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`serve.mjs berhenti dengan kode ${code}`))
    })
  })
}

interface Answer {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function send(options: {
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (part: Buffer) => parts.push(part))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(parts),
          }),
        )
      },
    )
    // A refused upload may close the socket before the whole body is written: that is the answer
    // being tested, so the write error is not a failure by itself.
    req.on('error', reject)
    req.setTimeout(10_000, () => req.destroy(new Error('geen antwoord')))
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'stockops-serve-'))
  mkdirSync(join(root, 'scripts'), { recursive: true })
  cpSync(join(process.cwd(), 'scripts', 'serve.mjs'), join(root, 'scripts', 'serve.mjs'))
  cpSync(join(process.cwd(), 'scripts', 'lib'), join(root, 'scripts', 'lib'), { recursive: true })
  mkdirSync(join(root, 'dist', 'client'), { recursive: true })
  mkdirSync(join(root, 'dist', 'server'), { recursive: true })
  writeFileSync(join(root, 'dist', 'client', 'app.js'), BIG_JS)
  writeFileSync(join(root, 'dist', 'client', 'tiny.js'), 'x')
  // The server bundle: /_serverFn/echo reads the whole body, /_serverFn/big answers with JSON.
  writeFileSync(
    join(root, 'dist', 'server', 'server.js'),
    `export default {
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname.endsWith('/echo')) {
      const text = await request.text()
      return new Response(String(text.length), { headers: { 'content-type': 'text/plain' } })
    }
    return new Response(JSON.stringify({ rows: 'x'.repeat(5000) }), {
      headers: { 'content-type': 'application/json' },
    })
  },
}
`,
  )
  port = await freePort()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    MAX_BODY_BYTES: String(BODY_LIMIT),
    NODE_ENV: 'production',
  }
  // Without DB_NAME the server skips adding its columns, so this test needs no database.
  for (const name of [
    'TLS_CERT_FILE',
    'TLS_KEY_FILE',
    'STOCKOPS_BASE_PATH',
    'APP_ENV',
    'DB_NAME',
  ]) {
    delete env[name]
  }
  child = spawn(process.execPath, [join(root, 'scripts', 'serve.mjs')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await waitUntilListening(child)
}, 30_000)

afterAll(async () => {
  // On Windows the folder cannot be removed while the server still has it as its working directory.
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill()
    await exited
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('serve.mjs: kompresi', () => {
  it('berkas statis besar dikirim gzip bila klien mau, dan isinya utuh', async () => {
    const answer = await send({ path: '/app.js', headers: { 'Accept-Encoding': 'gzip' } })

    expect(answer.status).toBe(200)
    expect(answer.headers['content-encoding']).toBe('gzip')
    expect(String(answer.headers.vary)).toContain('Accept-Encoding')
    expect(Number(answer.headers['content-length'])).toBe(answer.body.length)
    expect(answer.body.length).toBeLessThan(BIG_JS.length)
    expect(gunzipSync(answer.body).toString()).toBe(BIG_JS)
  })

  it('tanpa Accept-Encoding berkas dikirim apa adanya', async () => {
    const answer = await send({ path: '/app.js' })

    expect(answer.headers['content-encoding']).toBeUndefined()
    expect(answer.body.toString()).toBe(BIG_JS)
  })

  it('berkas yang sangat kecil tidak dikompres', async () => {
    const answer = await send({ path: '/tiny.js', headers: { 'Accept-Encoding': 'gzip' } })

    expect(answer.headers['content-encoding']).toBeUndefined()
    expect(answer.body.toString()).toBe('x')
  })

  it('jawaban JSON dari bundel server dikompres tanpa Content-Length lama', async () => {
    const answer = await send({ path: '/_serverFn/big', headers: { 'Accept-Encoding': 'gzip' } })

    expect(answer.status).toBe(200)
    expect(answer.headers['content-encoding']).toBe('gzip')
    expect(JSON.parse(gunzipSync(answer.body).toString())).toEqual({ rows: 'x'.repeat(5000) })
  })
})

describe('serve.mjs: URL dan ukuran body', () => {
  it('jalur URL yang rusak dijawab 400, bukan 500', async () => {
    const answer = await send({ path: '/%zz' })

    expect(answer.status).toBe(400)
  })

  it('body kecil sampai utuh ke bundel server', async () => {
    const answer = await send({ method: 'POST', path: '/_serverFn/echo', body: 'halo' })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('4')
  })

  it('Content-Length di atas batas dijawab 413 sebelum body dibaca', async () => {
    const body = 'x'.repeat(BODY_LIMIT * 20)
    const answer = await send({
      method: 'POST',
      path: '/_serverFn/echo',
      headers: { 'Content-Length': String(body.length) },
      body,
    })

    expect(answer.status).toBe(413)
  })

  it('body chunked tanpa Content-Length yang melewati batas dijawab 413', async () => {
    const answer = await send({
      method: 'POST',
      path: '/_serverFn/echo',
      headers: { 'Transfer-Encoding': 'chunked' },
      body: 'x'.repeat(BODY_LIMIT * 20),
    })

    expect(answer.status).toBe(413)
  })
})
