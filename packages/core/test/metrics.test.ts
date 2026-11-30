import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addTotals, emptyTotals, MetricsInputError, normalizeRange, presetRange, purgedBeforeKey, scopedMetrics, type ScopedMetrics, Store } from '../src/index.ts'
import { RANGE, seedMetrics, stable } from './metrics.fixture.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
  seedMetrics(store)
})
afterEach(() => store.close())

/** Totals agree with the sum of the breakdown; every drillable row equals the scope it drills to. */
function expectConsistent(store: Store, m: ScopedMetrics, range: { from?: string; to?: string }): void {
  const sum = m.breakdown.rows.reduce((acc, r) => addTotals(acc, r.totals), emptyTotals())
  expect(stable({ ...m, totals: sum })).toEqual(stable(m))
  for (const row of m.breakdown.rows) {
    if (!row.drill) continue
    const below = scopedMetrics(store, { ...range, project: row.drill.project, prdId: row.drill.prd })
    expect(stable(below).totals).toEqual(stable({ ...m, totals: row.totals }).totals)
  }
}

const row = (m: ReturnType<typeof scopedMetrics>, id: string | null) => m.breakdown.rows.find((r) => r.id === id)!

describe('scopedMetrics — All projects', () => {
  it('sums every project, archived ones included and flagged', () => {
    const m = scopedMetrics(store, RANGE)
    expect(m.scope.level).toBe('all')
    expect(m.breakdown.level).toBe('project')
    expect(m.breakdown.rows.map((r) => [r.id, r.archived])).toEqual([
      ['alpha', false],
      ['beta', true],
      ['gamma', true],
    ])
    expect(m.totals.tasks.total).toBe(10)
    expect(m.totals.runs).toMatchObject({ total: 10, costRecorded: 6, tokensRecorded: 7, inputTokens: 1760, outputTokens: 880 })
    expect(m.totals.runs.costUsd).toBeCloseTo(1.75)
    expect(m.totals.runs.durationMs).toBe(7500 + 11900)
    expect(m.totals.verifications).toEqual({ total: 5, pass: 3, fail: 2 })
    expect(row(m, 'gamma').totals.tasks.total).toBe(0)
    expectConsistent(store, m, RANGE)
  })

  it('all time counts every record', () => {
    const m = scopedMetrics(store)
    expect(m.range).toEqual({ from: null, to: null })
    expect(m.totals.tasks.total).toBe(13)
    expect(m.totals.runs.total).toBe(13)
    expect(m.totals.verifications.total).toBe(7)
    expectConsistent(store, m, {})
  })
})

describe('scopedMetrics — Project', () => {
  it('is its PRDs plus the loose bucket', () => {
    const m = scopedMetrics(store, { ...RANGE, project: 'alpha' })
    expect(m.scope).toMatchObject({ level: 'project', project: { id: 'alpha', name: 'Alpha', archived: false } })
    expect(m.breakdown.rows.map((r) => [r.kind, r.id])).toEqual([
      ['prd', 'A1'],
      ['prd', 'A2'], // root created before the range; its child and run are inside
      ['loose', null],
    ])
    const loose = row(m, null)
    expect(loose.totals.tasks.total).toBe(2) // standalone L1 + orphan O1
    expect(loose.totals.runs.total).toBe(1)
    expect(m.totals.tasks.total).toBe(7)
    expect(m.totals.runs).toMatchObject({ total: 6, costRecorded: 4, tokensRecorded: 4, durationMs: 7500, inputTokens: 650, outputTokens: 325 })
    expect(m.totals.runs.costUsd).toBeCloseTo(0.65)
    expect(m.totals.verifications).toEqual({ total: 3, pass: 2, fail: 1 })
    expectConsistent(store, m, RANGE)
  })

  it('a document-intaken root without children is a PRD; empty buckets are left out', () => {
    const m = scopedMetrics(store, { ...RANGE, project: 'beta' })
    expect(m.scope.project?.archived).toBe(true)
    expect(m.breakdown.rows.map((r) => r.id).sort()).toEqual(['B1', 'B2'])
    expectConsistent(store, m, RANGE)
  })
})

describe('scopedMetrics — PRD', () => {
  it('includes the root and every descendant once, broken down by direct child subtree', () => {
    const m = scopedMetrics(store, { ...RANGE, prdId: 'A1' })
    expect(m.scope).toMatchObject({ level: 'prd', project: { id: 'alpha' }, prd: { id: 'A1', state: 'done' } })
    expect(m.breakdown.rows.map((r) => [r.kind, r.id, r.totals.tasks.total, r.totals.runs.total])).toEqual([
      ['self', 'A1', 1, 1],
      ['subtree', 'A1a', 1, 1],
      ['subtree', 'A1b', 2, 2], // A1b + A1b1 (A1b2 created before the range, its run r4 inside)
    ])
    expect(m.totals.tasks.total).toBe(4)
    expect(m.totals.tasks.byState.done).toBe(4)
    expect(m.totals.runs).toMatchObject({ total: 4, costRecorded: 3, durationMs: 3800 })
    expect(m.totals.runs.costUsd).toBeCloseTo(0.35)
    expect(m.totals.verifications).toEqual({ total: 3, pass: 2, fail: 1 })
    expectConsistent(store, m, RANGE)
  })

  it('accepts a matching project and refuses bad scopes', () => {
    expect(scopedMetrics(store, { project: 'alpha', prdId: 'A1' }).scope.level).toBe('prd')
    expect(() => scopedMetrics(store, { project: 'beta', prdId: 'A1' })).toThrow(/belongs to project 'alpha'/)
    expect(() => scopedMetrics(store, { prdId: 'A1b' })).toThrow(/not a PRD/)
    const unknown = (() => {
      try {
        scopedMetrics(store, { project: 'nope' })
      } catch (e) {
        return e
      }
    })() as MetricsInputError
    expect(unknown).toBeInstanceOf(MetricsInputError)
    expect(unknown.status).toBe(404)
  })
})

describe('range', () => {
  it('is half-open [from, to) and normalized to ISO-UTC', () => {
    expect(normalizeRange('2026-11-01T01:00:00+01:00', '2026-11-19T19:00:00-05:00')).toEqual(RANGE)
    // r1 sits on `from` (in), r7 on `to` (out)
    const a2 = scopedMetrics(store, { ...RANGE, prdId: 'A2' })
    expect(a2.totals.runs.total).toBe(1)
    expect(scopedMetrics(store, { from: RANGE.from, to: '2026-11-01T00:00:00.001Z', prdId: 'A1' }).totals.runs.total).toBe(1)
  })

  it('rejects unparseable and inverted ranges', () => {
    expect(() => normalizeRange('soon')).toThrow(MetricsInputError)
    expect(() => normalizeRange(RANGE.to, RANGE.from)).toThrow(/before/)
    expect(() => presetRange('1w')).toThrow(MetricsInputError)
    expect(presetRange('all')).toEqual({ from: null, to: null })
    expect(presetRange('24h', Date.parse(RANGE.to)).from).toBe('2026-11-19T00:00:00.000Z')
  })
})

describe('retention notice', () => {
  it('is off without any cutoff', () => {
    expect(scopedMetrics(store, RANGE).retention).toEqual({ limited: false, purgedBefore: null, projects: [], message: null })
  })

  it('a project watermark inside the range (or an unbounded range) limits it; before the range it does not', () => {
    store.projects.setSetting(purgedBeforeKey('alpha'), '2026-11-05T00:00:00.000Z', 'test')
    const inside = scopedMetrics(store, { ...RANGE, project: 'alpha' }).retention
    expect(inside).toMatchObject({ limited: true, purgedBefore: '2026-11-05T00:00:00.000Z' })
    expect(inside.message).toBe('Detail before Nov 5, 2026 was cleaned up; totals for this range may be incomplete.')
    expect(scopedMetrics(store, { project: 'alpha' }).retention.limited).toBe(true)
    // beta has no watermark
    expect(scopedMetrics(store, { project: 'beta' }).retention.limited).toBe(false)
    // All includes alpha
    expect(scopedMetrics(store, RANGE).retention.projects).toEqual([
      { projectId: 'alpha', purgedBefore: '2026-11-05T00:00:00.000Z', source: 'watermark', limited: true },
    ])

    store.projects.setSetting(purgedBeforeKey('alpha'), '2026-10-20T00:00:00.000Z', 'test')
    const before = scopedMetrics(store, { ...RANGE, prdId: 'A1' }).retention
    expect(before.limited).toBe(false)
    expect(before.projects[0]).toMatchObject({ projectId: 'alpha', limited: false })
  })

  it('a global purge event applies to every project', () => {
    store.db
      .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES('ev_p', NULL, 'purge', 'human:x', ?, ?)`)
      .run(JSON.stringify({ cutoff: '2026-11-02T00:00:00.000Z', tasks: 3 }), '2026-11-02T00:00:00.000Z')
    const r = scopedMetrics(store, RANGE).retention
    expect(r.limited).toBe(true)
    expect(r.projects.map((p) => [p.projectId, p.source])).toEqual([
      ['alpha', 'purge-event'],
      ['beta', 'purge-event'],
      ['gamma', 'purge-event'],
    ])
    expect(scopedMetrics(store, { from: '2026-11-03T00:00:00.000Z', project: 'beta' }).retention.limited).toBe(false)
  })
})
