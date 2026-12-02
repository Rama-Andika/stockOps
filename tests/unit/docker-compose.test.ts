import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const compose = readFileSync(
  fileURLToPath(new URL('../../docker-compose.yml', import.meta.url)),
  'utf8',
)

describe('docker-compose.yml', () => {
  it('runs the app with NODE_ENV production, so the production secret checks are on', () => {
    expect(compose).toMatch(/^\s+NODE_ENV: production$/m)
    expect(compose).not.toMatch(/NODE_ENV: (staging|development|test)/)
  })

  it('publishes the port on 127.0.0.1 only, so only the reverse proxy can reach it', () => {
    expect(compose).toContain('- "127.0.0.1:${PORT:?')
    expect(compose).not.toMatch(/^\s+- "0\.0\.0\.0:/m)
    expect(compose).not.toMatch(/^\s+- "\$\{PORT/m)
    expect(compose).not.toMatch(/^\s+- "\d+:\d+"/m)
  })

  it('pins a major version of the Node image and never uses latest', () => {
    const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)].map((match) => match[1])
    expect(images.length).toBeGreaterThan(0)
    for (const image of images) expect(image).toMatch(/^node:\d+-slim$/)
  })

  it('keeps every secret out of the file: they come from stockops.env', () => {
    expect(compose).not.toMatch(/DB_PASSWORD|CREDENTIAL_HMAC_SECRET|DB_USER|DB_NAME|DB_HOST/)
    expect(compose).toContain('../../stockops.env')
  })

  it('runs as the user who starts it, and refuses to start without that user', () => {
    expect(compose).toContain('${APP_UID:?')
    expect(compose).toContain('${APP_GID:?')
  })

  it('caps the Docker log size, because json-file never rotates by default', () => {
    expect(compose).toContain('max-size')
    expect(compose).toContain('max-file')
  })

  it('lets the container reach the database on the host', () => {
    expect(compose).toContain('"host.docker.internal:host-gateway"')
  })

  it('keeps the dependency install behind a profile, so "up" never runs it', () => {
    expect(compose).toContain('profiles: ["tools"]')
  })

  it('keeps the log folder outside /app and refuses to create it as root', () => {
    expect(compose).toContain('LOG_DIR: /logs')
    expect(compose).toContain('target: /logs')
    expect(compose).toContain('create_host_path: false')
  })
})
