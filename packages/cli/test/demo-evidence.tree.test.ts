import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, type Task, type WorkerOutcome } from '@maop/core'
import type { Catalog } from '@maop/catalog'
import { createApp } from '@maop/orchestrator'
import { evaluateTreeRun } from '../src/demo-evidence.ts'
import { ANY_VERSION, READY_HANDOFF } from '../../core/test/helpers.ts'

const A = 'agent:pool-1-aaaa'
const B = 'agent:pool-2-bbbb'
let store: Store
let clock: number
beforeEach(() => {
  store = new Store(':memory:')
  clock = Date.parse('2026-01-01T00:00:00.000Z')
})
afterEach(() => {
  store.close()
})

const at = () => new Date((clock += 1000)).toISOString()
function claim(t: Task, agentId: string) {
  const asg = store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })
  if (!asg) throw new Error(`no claim on ${t.title} (${store.getTask(t.id)!.state})`)
  store.db.prepare(`UPDATE claims SET claimed_at = ? WHERE id = ?`).run(at(), asg.claim.id)
  return asg.claim
}
function finish(c: { id: string; token: string; taskId: string }, outcome: WorkerOutcome, by: string) {
  const res = store.completeStep(c.token, outcome, by)
  if (!res.ok) throw new Error(res.reason)
  store.db.prepare(`UPDATE runs SET created_at = ? WHERE claim_id = ?`).run(at(), c.id)
  store.db.prepare(`UPDATE verifications SET created_at = ? WHERE task_id = ? AND created_at > ?`).run(new Date(clock).toISOString(), c.taskId, new Date(clock - 1).toISOString())
}
const text = (name: string): WorkerOutcome => ({ status: 'delivered', artifact: { kind: 'text', summary: name, content: `${name} body` } })
const pass = (t: Task): WorkerOutcome => ({
  status: 'delivered',
  verification: { verdict: 'pass', criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass', evidence: 'ok' })) },
})
const spec = (title: string, key: string, extra: Record<string, unknown> = {}) => ({ ...READY_HANDOFF, title, key, outcome: 'O', owner: 'human:demo', role: 'implementer', ...extra })
const briefSpec = (title: string, key: string) => ({ ...READY_HANDOFF, title, key, outcome: 'O', owner: 'human:demo', deliverable: '' })
function poolEvent(type: string, workerId: string, extra: Record<string, unknown> = {}) {
  store.db.prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`).run(`ev_${Math.random()}`, null, type, 'pool', JSON.stringify({ workerId, ...extra }), at())
}
const route = (t: Task) => store.transition(t.id, ['tasked'], 'ready', 'orchestrator')
const kid = (parent: Task, key: string) => store.listTasks({ parentId: parent.id }).find((k) => k.planKey === key)!

/** Root (oversized, assemble) → upload brief (flat, assemble: resume ∥ playable), privacy, coach (after upload). */
function runTree(opts: { secondPass?: boolean; selfVerifiedRoot?: boolean } = {}): string {
  for (const id of [A, B]) {
    store.upsertWorker({ id, name: id, roles: ['planner', 'implementer', 'verifier'], runner: 'mock' })
    poolEvent(EVENT.POOL_WORKER_STARTED, id.slice('agent:'.length))
  }
  const root = store.createTask({ ...READY_HANDOFF, title: 'Launch athlete video feedback', outcome: 'O', owner: 'human:demo' }, 'human:demo')
  store.transition(root.id, ['tasked'], 'planning', 'orchestrator')
  const upload = opts.secondPass === false ? spec('Video upload', 'upload') : briefSpec('Video upload', 'upload')
  finish(claim(root, A), { status: 'delivered', plan: { assessment: { size: opts.secondPass === false ? 'flat' : 'oversized', rationale: 'r' }, parent: { mode: 'assemble' }, children: [upload, spec('Privacy notice', 'privacy'), spec('Coach feedback', 'coach', { dependsOn: ['upload'] })] } as never }, A)
  const up = kid(root, 'upload')
  if (opts.secondPass !== false) {
    store.transition(up.id, ['tasked'], 'planning', 'orchestrator')
    finish(claim(up, B), { status: 'delivered', plan: { assessment: { size: 'flat', rationale: 'two parallel tasks' }, parent: { mode: 'assemble' }, children: [spec('Resume interrupted transfers', 'resume'), spec('Make video playable', 'playable')] } as never }, B)
    const [resume, playable] = [kid(up, 'resume'), kid(up, 'playable')]
    route(resume)
    route(playable)
    const c1 = claim(resume, A)
    const c2 = claim(playable, B) // parallel: both claimed before either finishes
    finish(c1, text('resume'), A)
    finish(c2, text('playable'), B)
    finish(claim(resume, B), pass(resume), B)
    finish(claim(playable, A), pass(playable), A)
    store.assembleParent(up.id)
    finish(claim(up, A), pass(up), A)
  } else {
    route(up)
    finish(claim(up, A), text('upload'), A)
    finish(claim(up, B), pass(up), B)
  }
  const privacy = kid(root, 'privacy')
  route(privacy)
  finish(claim(privacy, B), text('privacy'), B)
  finish(claim(privacy, A), pass(privacy), A)
  const coach = kid(root, 'coach')
  route(coach) // upload is verified: coach may start now
  finish(claim(coach, A), text('coach'), A)
  finish(claim(coach, B), pass(coach), B)
  for (const t of store.descendants(root.id)) store.recordPresentation(t.id, 'orchestrator')
  store.assembleParent(root.id)
  const v = claim(root, B)
  finish(v, pass(root), B)
  if (opts.selfVerifiedRoot) store.db.prepare(`UPDATE verifications SET created_by = 'maop:assembler' WHERE task_id = ?`).run(root.id)
  store.recordPresentation(root.id, 'orchestrator')
  for (const id of [A, B]) {
    store.markWorkerOffline(id, id)
    poolEvent(EVENT.POOL_WORKER_STOPPED, id.slice('agent:'.length), { code: 0, signal: null })
  }
  return root.id
}

async function failures(rootId: string): Promise<string[]> {
  const app = createApp({ config: { ...MaopConfigSchema.parse({}), root: '/' }, store, catalog: { listRoles: () => [] } as unknown as Catalog })
  const checks = await evaluateTreeRun(store, rootId, { fetchPath: async (p) => app.request(p), expected: [], minDepth: 1 })
  return checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`)
}

describe('evaluateTreeRun', () => {
  it('passes a two-level tree: second planning pass, parallel work, a dependency wait, independent closure', async () => {
    expect(await failures(runTree())).toEqual([])
  })

  it('fails without a second planning pass', async () => {
    expect((await failures(runTree({ secondPass: false }))).map((f) => f.split(':')[0])).toEqual(['parallel', 'second-planning-pass'])
  })

  it('fails on a duplicate child', async () => {
    const rootId = runTree()
    store.createTask({ ...READY_HANDOFF, title: 'Privacy notice', outcome: 'O', owner: 'human:demo', role: 'implementer', parentId: rootId }, 'human:demo')
    expect((await failures(rootId)).map((f) => f.split(':')[0])).toContain('no-duplicates')
  })

  it('fails when a dependent started before its prerequisite was verified', async () => {
    const rootId = runTree()
    const coach = store.listTasks({ parentId: rootId }).find((k) => k.planKey === 'coach')!
    store.db.prepare(`UPDATE claims SET claimed_at = '2025-01-01T00:00:00.000Z' WHERE task_id = ? AND step = 'execute'`).run(coach.id)
    expect((await failures(rootId)).map((f) => f.split(':')[0])).toContain('dependency-order')
  })

  it('fails when a parent was not verified independently', async () => {
    expect((await failures(runTree({ selfVerifiedRoot: true }))).join('\n')).toMatch(/closure: 'Launch athlete video feedback' was verified by its own deliverer/)
  })
})

it('a dependent that never started is not reported as starting early', async () => {
  const rootId = runTree()
  const coach = store.listTasks({ parentId: rootId }).find((k) => k.planKey === 'coach')!
  // as in the live record: the dependent never ran at all
  store.db.prepare(`DELETE FROM runs WHERE task_id = ?`).run(coach.id)
  store.db.prepare(`DELETE FROM claims WHERE task_id = ?`).run(coach.id)
  store.db.prepare(`DELETE FROM verifications WHERE task_id IN (SELECT id FROM tasks WHERE title = 'Video upload')`).run()
  expect((await failures(rootId)).join('\n')).not.toMatch(/dependency-order/)
})
