// Shared seed for the scoped-metrics proofs (core, API and CLI): two projects
// with separate PRDs, nested subtrees, runs with and without usage, pass/fail
// verifications, and activity on both sides of the range.
import { expect } from 'vitest'
import { addTotals, emptyTotals, scopedMetrics, type ScopedMetrics, type Store } from '../src/index.ts'

export const RANGE = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' }
const IN = '2026-11-10T00:00:00.000Z'
const IN2 = '2026-11-15T12:00:00.000Z'
const BEFORE = '2026-10-15T00:00:00.000Z'
const AFTER = '2026-11-25T00:00:00.000Z'

type T = [id: string, project: string, parent: string | null, state: string, createdAt: string, context?: string[]]
const TASKS: T[] = [
  // alpha / PRD A1: root + A1a + A1b{A1b1, A1b2 (created before the range)}
  ['A1', 'alpha', null, 'done', IN],
  ['A1a', 'alpha', 'A1', 'done', IN],
  ['A1b', 'alpha', 'A1', 'done', IN],
  ['A1b1', 'alpha', 'A1b', 'done', IN],
  ['A1b2', 'alpha', 'A1b', 'failed', BEFORE],
  // alpha / PRD A2: the root predates the range; its child does not
  ['A2', 'alpha', null, 'executing', BEFORE],
  ['A2a', 'alpha', 'A2', 'executing', IN],
  // alpha / loose: a standalone task and an orphan whose parent is gone
  ['L1', 'alpha', null, 'done', IN],
  ['O1', 'alpha', 'gone', 'done', IN],
  // beta / PRD B1: intaken from a document, never grew a tree
  ['B1', 'beta', null, 'done', IN, ['doc:prd.md']],
  // beta / PRD B2
  ['B2', 'beta', null, 'verifying', IN],
  ['B2a', 'beta', 'B2', 'ready', IN],
  ['B2a1', 'beta', 'B2a', 'done', BEFORE],
]

type R = [id: string, task: string, createdAt: string, cost: number | null, inTok: number | null, outTok: number | null, durationMs: number]
const RUNS: R[] = [
  ['r1', 'A1', RANGE.from, 0.1, 100, 50, 1000], // on the inclusive lower bound
  ['r2', 'A1a', IN, 0.2, 200, 100, 2000],
  ['r3', 'A1b1', IN, null, null, null, 500], // released: no usage
  ['r4', 'A1b2', IN, 0.05, 50, 25, 300], // task outside the range, run inside
  ['r5', 'A1a', BEFORE, 1, 1000, 1000, 9999], // outside
  ['r6', 'A2a', IN, 0.3, 300, 150, 3000],
  ['r7', 'A2', RANGE.to, 0.4, 400, 200, 4000], // on the exclusive upper bound: outside
  ['r8', 'L1', IN, null, null, null, 700],
  ['r9', 'B1', IN, 0.5, 500, 250, 5000],
  ['r10', 'B2a1', IN, 0.6, 600, 300, 6000],
  ['r11', 'B2a', IN, null, null, null, 800],
  ['r12', 'B2', AFTER, 2, 2000, 2000, 1], // outside
  ['r13', 'B2', IN2, null, 10, 5, 100], // tokens without cost
]

type V = [id: string, task: string, createdAt: string, verdict: 'pass' | 'fail']
const VERIFICATIONS: V[] = [
  ['v1', 'A1a', IN, 'pass'],
  ['v2', 'A1b1', IN, 'fail'],
  ['v3', 'A1b1', IN2, 'pass'],
  ['v4', 'A1', BEFORE, 'pass'], // outside
  ['v5', 'B1', IN, 'pass'],
  ['v6', 'B2a', IN, 'fail'],
  ['v7', 'A2a', AFTER, 'fail'], // outside
]

export function seedMetrics(store: Store): void {
  store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'created' }, 'test')
  store.projects.register({ id: 'beta', name: 'Beta', path: null, source: 'created' }, 'test')
  store.projects.register({ id: 'gamma', name: 'Gamma', path: null, source: 'created' }, 'test')
  const insT = store.db.prepare(
    `INSERT INTO tasks(id, project, parent_id, title, state, context, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`
  )
  for (const [id, project, parent, state, at, ctx] of TASKS) insT.run(id, project, parent, `Task ${id}`, state, JSON.stringify(ctx ?? []), at, at)
  const insR = store.db.prepare(
    `INSERT INTO runs(id, task_id, claim_id, step, role, agent_id, input_tokens, output_tokens, cost_usd, duration_ms, outcome_status, created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  for (const [id, task, at, cost, i, o, d] of RUNS) insR.run(id, task, `c_${id}`, 'execute', 'implementer', 'a1', i, o, cost, d, cost == null && i == null ? 'released' : 'delivered', at)
  const insV = store.db.prepare(`INSERT INTO verifications(id, task_id, verdict, created_by, created_at) VALUES(?,?,?,?,?)`)
  for (const [id, task, at, verdict] of VERIFICATIONS) insV.run(id, task, verdict, 'verifier', at)
  // beta is archived: it stays in All, flagged
  store.projects.archive('gamma', 'test')
  store.db.prepare(`UPDATE projects SET status = 'archived' WHERE id = 'beta'`).run()
}

/** Round money for comparison (sums of floats). */
export function stable(m: ScopedMetrics): ScopedMetrics {
  return JSON.parse(JSON.stringify(m, (_k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e6) / 1e6 : v)))
}

/** Totals agree with the sum of the breakdown; every drillable row equals the scope it drills to. */
export function expectConsistent(store: Store, m: ScopedMetrics, range: { from?: string; to?: string }): void {
  const sum = m.breakdown.rows.reduce((acc, r) => addTotals(acc, r.totals), emptyTotals())
  expect(stable({ ...m, totals: sum })).toEqual(stable(m))
  for (const row of m.breakdown.rows) {
    if (!row.drill) continue
    const below = scopedMetrics(store, { ...range, project: row.drill.project, prdId: row.drill.prd })
    expect(stable(below).totals).toEqual(stable({ ...m, totals: row.totals }).totals)
  }
}
