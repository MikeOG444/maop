// Regression tests for GET /api/metrics ?since= normalization: the store
// compares `since` lexically against ISO-UTC created_at values, so the route
// must normalize every Date.parse-able form (offset timestamps, 'Nov 29 2026',
// '11/29/2026') to new Date(since).toISOString() before calling roleStats.
// Before the fix, offset timestamps silently dropped rows and slash-form US
// dates lexically matched everything.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type MaopConfig } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import type { Hono } from 'hono'
import { createApp } from './api.ts'
import { ANY_VERSION, READY_HANDOFF } from '../../core/test/helpers.ts'

let store: Store
let catalog: Catalog
let catalogDir: string
let config: MaopConfig
let app: Hono

beforeEach(() => {
  store = new Store(':memory:')
  catalogDir = mkdtempSync(join(tmpdir(), 'maop-api-test-'))
  scaffoldDefaultCatalog(catalogDir)
  catalog = loadCatalog(catalogDir)
  config = { ...MaopConfigSchema.parse({}), root: catalogDir }
  app = createApp({ config, store, catalog })
})

afterEach(() => {
  store.close()
  rmSync(catalogDir, { recursive: true, force: true })
})

let runSeq = 0

/** Insert a minimal runs row directly; recordRun is private to the store. */
function insertRun(createdAt: string, role = 'implementer'): void {
  runSeq += 1
  store.db
    .prepare(
      `INSERT INTO runs(id, task_id, claim_id, step, role, agent_id, outcome_status, transition, created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`
    )
    .run(`r_test${runSeq}`, 't_test', `c_test${runSeq}`, 'execute', role, 'a_test', 'delivered', 'delivered', createdAt)
}

async function metricsRoles(since: string): Promise<{ role: string; runs: number }[]> {
  const res = await app.request(`/api/metrics?since=${encodeURIComponent(since)}`)
  expect(res.status).toBe(200)
  const body = (await res.json()) as { roles: { role: string; runs: number }[] }
  return body.roles
}

describe('GET /api/metrics ?since= normalization', () => {
  it('rejects an unparseable since with 400', async () => {
    const res = await app.request('/api/metrics?since=not-a-date')
    expect(res.status).toBe(400)
  })

  it('treats an offset timestamp as the same instant as its UTC form', async () => {
    // 2026-11-29T00:00:00+01:00 === 2026-11-28T23:00:00.000Z; this run is
    // 30 minutes after that instant and must be counted. A lexical compare
    // against the raw '+01:00' string would silently drop it.
    insertRun('2026-11-28T23:30:00.000Z')
    const offset = await metricsRoles('2026-11-29T00:00:00+01:00')
    const iso = await metricsRoles('2026-11-28T23:00:00.000Z')
    expect(offset).toEqual(iso)
    expect(offset).toHaveLength(1)
    expect(offset[0]!.runs).toBe(1)
  })

  it('excludes runs before an offset since, same as the equivalent ISO since', async () => {
    insertRun('2026-11-28T22:00:00.000Z') // an hour before the cutoff instant
    const offset = await metricsRoles('2026-11-29T00:00:00+01:00')
    const iso = await metricsRoles('2026-11-28T23:00:00.000Z')
    expect(offset).toEqual(iso)
    expect(offset).toHaveLength(0)
  })

  it("does not let a slash-form US date ('11/29/2026') match everything", async () => {
    // '11/29/2026' lexically precedes every '2026-…' ISO string, so before the
    // fix this since matched all rows, years-old ones included.
    insertRun('2020-01-01T00:00:00.000Z')
    expect(await metricsRoles('11/29/2026')).toHaveLength(0)
  })

  it("filters with a 'Nov 29 2026'-style date instead of matching nothing", async () => {
    // 'Nov…' lexically follows every '2026-…' ISO string, so before the fix
    // this since matched no rows at all. Dec 1 2026 UTC is after the cutoff
    // in every timezone Date.parse could have assumed for it.
    insertRun('2026-12-01T12:00:00.000Z')
    insertRun('2020-01-01T00:00:00.000Z', 'planner')
    const roles = await metricsRoles('Nov 29 2026')
    expect(roles).toHaveLength(1)
    expect(roles[0]!.role).toBe('implementer')
  })
})

describe('GET /api/deliveries/:id', () => {
  it('returns the delivery with its task and the verifications of exactly that version, or 404', async () => {
    const { Store: S, MaopConfigSchema: C } = await import('@maop/core')
    const { createApp: make } = await import('./api.ts')
    const s = new S(':memory:')
    const t = s.createTask({ ...READY_HANDOFF, title: 'T', outcome: 'O', owner: 'human:m', role: 'implementer' }, 'human:m')
    s.transition(t.id, ['tasked'], 'ready', 'test')
    const exec = s.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w', roles: ['implementer'] })!
    s.completeStep(exec.claim.token, { status: 'delivered', artifact: { kind: 'text', summary: 'S', content: 'C' } })
    const ver = s.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v', roles: ['verifier'] })!
    s.completeStep(ver.claim.token, { status: 'delivered', verification: { verdict: 'pass', criteria: [{ criterion: 'it is done', status: 'pass', evidence: 'read C' }] } })
    const app = make({ config: { ...C.parse({}), root: '/' }, store: s, catalog: { listRoles: () => [] } as never })
    const d = s.latestDelivery(t.id)!
    const res = await app.request(`/api/deliveries/${d.id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, any>
    expect(body.delivery.artifact.content).toBe('C')
    expect(body.task).toEqual(expect.objectContaining({ id: t.id, title: 'T' }))
    expect(body.verifications.map((v: { verdict: string }) => v.verdict)).toEqual(['pass'])
    expect((await app.request('/api/deliveries/d_missing')).status).toBe(404)
    s.close()
  })
})
