import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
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
  port?: number
}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: options.port ?? port,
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

function fakeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stockops-serve-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  cpSync(join(process.cwd(), 'scripts', 'serve.mjs'), join(dir, 'scripts', 'serve.mjs'))
  cpSync(join(process.cwd(), 'scripts', 'lib'), join(dir, 'scripts', 'lib'), { recursive: true })
  mkdirSync(join(dir, 'dist', 'client'), { recursive: true })
  mkdirSync(join(dir, 'dist', 'server'), { recursive: true })
  return dir
}

function serverEnv(serverPort: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(serverPort),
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
  return env
}

async function startServer(dir: string, serverPort: number): Promise<ChildProcess> {
  const proc = spawn(process.execPath, [join(dir, 'scripts', 'serve.mjs')], {
    cwd: dir,
    env: serverEnv(serverPort),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await waitUntilListening(proc)
  return proc
}

async function stopServer(proc: ChildProcess | undefined, dir: string | undefined): Promise<void> {
  // On Windows the folder cannot be removed while the server still has it as its working directory.
  if (proc && proc.exitCode === null) {
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
    proc.kill()
    await exited
  }
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

beforeAll(async () => {
  root = fakeProject()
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
  child = await startServer(root, port)
}, 30_000)

afterAll(() => stopServer(child, root))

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

// A server's settings do not set STOCKOPS_BASE_PATH, so the sub-folder has to come from the stamped
// service worker. The real stamp script writes it here, so a change to what it writes fails too.
describe('serve.mjs: alamat sub-folder dari hasil build', () => {
  let dir: string
  let server: ChildProcess
  let subPort: number

  beforeAll(async () => {
    dir = fakeProject()
    cpSync(join(process.cwd(), 'scripts', 'stamp-sw.mjs'), join(dir, 'scripts', 'stamp-sw.mjs'))
    cpSync(join(process.cwd(), 'public', 'sw.js'), join(dir, 'dist', 'client', 'sw.js'))
    writeFileSync(join(dir, 'package.json'), '{ "type": "module", "version": "0.0.0" }')
    writeFileSync(join(dir, 'dist', 'client', 'app.js'), 'x')
    writeFileSync(join(dir, 'dist', 'server', 'server.js'), 'export default {}')
    subPort = await freePort()
    execFileSync(process.execPath, [join(dir, 'scripts', 'stamp-sw.mjs')], {
      cwd: dir,
      env: { ...serverEnv(subPort), STOCKOPS_BASE_PATH: '/klien.staging/' },
      stdio: 'ignore',
    })
    server = await startServer(dir, subPort)
  }, 30_000)

  afterAll(() => stopServer(server, dir))

  it('melayani berkas di bawah alamat itu, dan "/" diarahkan ke sana', async () => {
    const file = await send({ port: subPort, path: '/klien.staging/app.js' })
    expect(file.status).toBe(200)
    expect(file.body.toString()).toBe('x')

    const home = await send({ port: subPort, path: '/' })
    expect(home.status).toBe(301)
    expect(home.headers.location).toBe('/klien.staging/')
  })
})
