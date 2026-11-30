import { describe, expect, it } from 'vitest'
import { MaopConfigSchema, Store } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './api.ts'
import { isLoopbackHost, isLoopbackOrigin } from './api.guard.ts'

function app() {
  const dir = mkdtempSync(join(tmpdir(), 'maop-guard-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  const store = new Store(':memory:')
  const config = { ...MaopConfigSchema.parse({}), root: dir, workspacesDir: join(dir, 'ws'), catalogDir: join(dir, 'catalog') }
  return { store, app: createApp({ config, store, catalog: loadCatalog(join(dir, 'catalog')) }) }
}

describe('local-only API guard', () => {
  it('classifies hosts and origins', () => {
    expect(isLoopbackHost('127.0.0.1:4100')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('[::1]:4100')).toBe(true)
    expect(isLoopbackHost('evil.example:4100')).toBe(false)
    expect(isLoopbackOrigin('http://127.0.0.1:4100')).toBe(true)
    expect(isLoopbackOrigin('null')).toBe(false)
    expect(isLoopbackOrigin('https://evil.example')).toBe(false)
  })

  it('refuses a cross-site no-cors POST (text/plain body, foreign Origin)', async () => {
    const { app: a, store } = app()
    const body = JSON.stringify({ mode: 'create', path: '/tmp/x', by: 'x' })
    const res = await a.request('http://127.0.0.1:4100/api/projects', { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body })
    expect(res.status).toBe(403)
    // even without an Origin, a non-JSON body is refused
    const res2 = await a.request('http://127.0.0.1:4100/api/cleanup/apply', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"by":"x"}' })
    expect(res2.status).toBe(415)
    expect(store.projects.list().map((p) => p.path)).not.toContain('/tmp/x')
  })

  it('refuses a DNS-rebinding read (foreign Host) and allows the dashboard', async () => {
    const { app: a } = app()
    expect((await a.request('http://evil.example:4100/api/board', { headers: { host: 'evil.example:4100' } })).status).toBe(403)
    expect((await a.request('http://127.0.0.1:4100/api/board', { headers: { origin: 'http://127.0.0.1:4100', 'sec-fetch-site': 'same-origin' } })).status).toBe(200)
  })
})
