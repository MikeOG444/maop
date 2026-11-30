// GET /api/metrics/scoped: validation, normalization, and the drill-down
// consistency proof over HTTP (All = Σ projects, Project = Σ PRDs + loose,
// PRD = root + descendants once).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addTotals, emptyTotals, MaopConfigSchema, purgedBeforeKey, scopedMetrics, Store, type ScopedMetrics } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import type { Hono } from 'hono'
import { createApp } from './api.ts'
import { RANGE, seedMetrics, stable } from '../../core/test/metrics.fixture.ts'

let store: Store
let dir: string
let app: Hono

beforeEach(() => {
  store = new Store(':memory:')
  seedMetrics(store)
  dir = mkdtempSync(join(tmpdir(), 'maop-api-metrics-'))
  scaffoldDefaultCatalog(dir)
  app = createApp({ config: { ...MaopConfigSchema.parse({}), root: dir }, store, catalog: loadCatalog(dir) })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

async function get(qs: Record<string, string>): Promise<{ status: number; body: ScopedMetrics & { error?: string } }> {
  const res = await app.request(`/api/metrics/scoped?${new URLSearchParams(qs)}`)
  return { status: res.status, body: (await res.json()) as ScopedMetrics & { error?: string } }
}

describe('GET /api/metrics/scoped', () => {
  it('rejects bad dates and inverted ranges with 400, unknown scopes with 404', async () => {
    expect((await get({ from: 'yesterday-ish' })).status).toBe(400)
    expect((await get({ to: 'nope' })).status).toBe(400)
    expect((await get({ from: RANGE.to, to: RANGE.from })).status).toBe(400)
    expect((await get({ project: 'nope' })).status).toBe(404)
    expect((await get({ prd: 'nope' })).status).toBe(404)
    expect((await get({ prd: 'A1b' })).status).toBe(400)
  })

  it('normalizes offset and local date forms to ISO-UTC like /api/metrics', async () => {
    const { status, body } = await get({ from: '2026-11-01T01:00:00+01:00', to: '2026-11-19T19:00:00-05:00' })
    expect(status).toBe(200)
    expect(body.range).toEqual(RANGE)
  })

  it('totals agree at every level: All = Σ projects, Project = Σ PRDs + loose, PRD = root + descendants once', async () => {
    const all = (await get(RANGE)).body
    expect(stable(all)).toEqual(stable(scopedMetrics(store, RANGE)))
    const sum = (rows: ScopedMetrics['breakdown']['rows']) => stable({ totals: rows.reduce((a, r) => addTotals(a, r.totals), emptyTotals()) } as ScopedMetrics).totals
    expect(sum(all.breakdown.rows)).toEqual(stable(all).totals)
    for (const p of all.breakdown.rows) {
      const proj = (await get({ ...RANGE, project: p.id! })).body
      expect(stable(proj).totals).toEqual(stable({ totals: p.totals } as ScopedMetrics).totals)
      expect(sum(proj.breakdown.rows)).toEqual(stable(proj).totals)
      for (const r of proj.breakdown.rows.filter((x) => x.kind === 'prd')) {
        const prd = (await get({ ...RANGE, project: p.id!, prd: r.id! })).body
        expect(stable(prd).totals).toEqual(stable({ totals: r.totals } as ScopedMetrics).totals)
        expect(sum(prd.breakdown.rows)).toEqual(stable(prd).totals)
      }
    }
    expect(all.totals.tasks.total).toBe(10)
    expect(all.totals.runs).toMatchObject({ total: 10, costRecorded: 6 })
  })

  it('carries the retention notice when a watermark falls inside the range', async () => {
    expect((await get({ ...RANGE, project: 'alpha' })).body.retention.limited).toBe(false)
    store.projects.setSetting(purgedBeforeKey('alpha'), '2026-11-05T00:00:00.000Z', 'test')
    const r = (await get({ ...RANGE, project: 'alpha' })).body.retention
    expect(r).toMatchObject({ limited: true, purgedBefore: '2026-11-05T00:00:00.000Z' })
    expect(r.message).toMatch(/^Detail before Nov 5, 2026 was cleaned up/)
    expect((await get({ from: '2026-11-06T00:00:00.000Z', project: 'alpha' })).body.retention.limited).toBe(false)
  })

  it('leaves /api/metrics unchanged', async () => {
    const res = await app.request('/api/metrics')
    expect(res.status).toBe(200)
    expect(Object.keys((await res.json()) as object).sort()).toEqual(['recentRuns', 'roles'])
  })
})
