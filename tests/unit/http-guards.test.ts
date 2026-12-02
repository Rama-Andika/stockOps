import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { describe, expect, it } from 'vitest'
import {
  acceptsGzip,
  BodyTooLargeError,
  createByteLimiter,
  declaredBodyTooLarge,
  DEFAULT_MAX_BODY_BYTES,
  isCompressibleType,
  parseMaxBodyBytes,
  safeDecodePath,
  shouldCompress,
  // @ts-expect-error - ESM script without TypeScript declarations
} from '../../scripts/lib/http-guards.mjs'

const sink = () =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })

describe('parseMaxBodyBytes', () => {
  it('memakai angka yang valid', () => {
    expect(parseMaxBodyBytes('1048576')).toBe(1_048_576)
    expect(parseMaxBodyBytes(' 2048 ')).toBe(2048)
  })

  it('kembali ke bawaan untuk nilai kosong, bukan angka, atau tidak positif', () => {
    for (const raw of [undefined, '', 'abc', '12abc', '0', '-5', '1.5', '1e6']) {
      expect(parseMaxBodyBytes(raw as string | undefined), String(raw)).toBe(DEFAULT_MAX_BODY_BYTES)
    }
  })
})

describe('declaredBodyTooLarge', () => {
  it('menolak bila Content-Length melebihi batas', () => {
    expect(declaredBodyTooLarge('1001', 1000)).toBe(true)
  })

  it('menerima bila tepat di batas atau di bawahnya', () => {
    expect(declaredBodyTooLarge('1000', 1000)).toBe(false)
    expect(declaredBodyTooLarge('10', 1000)).toBe(false)
  })

  it('header yang hilang atau rusak bukan jawaban (unggahan chunked tidak punya header ini)', () => {
    expect(declaredBodyTooLarge(undefined, 1000)).toBe(false)
    expect(declaredBodyTooLarge('', 1000)).toBe(false)
    expect(declaredBodyTooLarge('abc', 1000)).toBe(false)
  })
})

describe('createByteLimiter', () => {
  it('meneruskan body yang muat', async () => {
    const received: Buffer[] = []
    const collect = new Writable({
      write(chunk, _encoding, callback) {
        received.push(chunk as Buffer)
        callback()
      },
    })

    await pipeline(
      Readable.from([Buffer.alloc(10), Buffer.alloc(5)]),
      createByteLimiter(15),
      collect,
    )

    expect(Buffer.concat(received)).toHaveLength(15)
  })

  it('gagal dengan BodyTooLargeError begitu byte yang lewat melebihi batas', async () => {
    const run = pipeline(
      Readable.from([Buffer.alloc(10), Buffer.alloc(10)]),
      createByteLimiter(15),
      sink(),
    )

    await expect(run).rejects.toBeInstanceOf(BodyTooLargeError)
  })

  it('menghitung byte sebenarnya, bukan header: banyak potongan kecil tetap kena batas', async () => {
    const chunks = Array.from({ length: 100 }, () => Buffer.alloc(10))

    await expect(pipeline(Readable.from(chunks), createByteLimiter(500), sink())).rejects.toThrow(
      'melebihi batas',
    )
  })
})

describe('safeDecodePath', () => {
  it('mendekode escape yang sah', () => {
    expect(safeDecodePath('/assets/a%20b.js')).toBe('/assets/a b.js')
    expect(safeDecodePath('/plain.js')).toBe('/plain.js')
  })

  it('mengembalikan null untuk escape yang rusak', () => {
    expect(safeDecodePath('/x/%zz')).toBeNull()
    expect(safeDecodePath('/x/%E0%A4%A')).toBeNull()
  })
})

describe('acceptsGzip', () => {
  it.each([
    ['gzip', true],
    ['gzip, deflate, br', true],
    ['deflate, gzip;q=0.5', true],
    ['*', true],
    ['*;q=0', false],
    ['gzip;q=0', false],
    ['gzip;q=0, *', false],
    ['br, deflate', false],
    ['identity', false],
    ['', false],
    ['GZIP', true],
  ])('%s → %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected)
  })

  it('tanpa header berarti tidak', () => {
    expect(acceptsGzip(undefined)).toBe(false)
  })
})

describe('isCompressibleType', () => {
  it.each([
    ['text/html; charset=utf-8', true],
    ['text/javascript; charset=utf-8', true],
    ['text/css', true],
    ['application/json; charset=utf-8', true],
    ['application/javascript', true],
    ['application/manifest+json; charset=utf-8', true],
    ['application/x-ndjson', true],
    ['image/svg+xml', true],
    ['text/event-stream', false],
    ['image/png', false],
    ['image/x-icon', false],
    ['font/woff2', false],
    ['application/octet-stream', false],
    ['application/gzip', false],
  ])('%s → %s', (type, expected) => {
    expect(isCompressibleType(type)).toBe(expected)
  })

  it('tanpa Content-Type berarti tidak', () => {
    expect(isCompressibleType(undefined)).toBe(false)
    expect(isCompressibleType(null)).toBe(false)
  })
})

describe('shouldCompress', () => {
  const base = {
    status: 200,
    contentType: 'application/json',
    contentEncoding: null,
    acceptEncoding: 'gzip, deflate',
  }

  it('mengompres jawaban 200 bertipe teks yang diterima klien', () => {
    expect(shouldCompress(base)).toBe(true)
  })

  it.each([
    ['status bukan 200', { ...base, status: 304 }],
    ['sudah dikompres pihak lain', { ...base, contentEncoding: 'br' }],
    ['tipe biner', { ...base, contentType: 'image/png' }],
    ['klien tidak menerima gzip', { ...base, acceptEncoding: 'identity' }],
    ['klien tidak mengirim Accept-Encoding', { ...base, acceptEncoding: undefined }],
  ])('tidak mengompres: %s', (_label, input) => {
    expect(shouldCompress(input)).toBe(false)
  })
})
