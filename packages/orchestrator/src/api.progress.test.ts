import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import type { PoolStatus, WorkerPool } from './pool.ts'
import { ANY_VERSION, fullSpec } from '../../core/test/helpers.ts'

let dir: string
let store: Store
let catalog: Catalog
let config: MaopConfig
let orchestrator: Orchestrator
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-progress-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  config = { ...MaopConfigSchema.parse({}), root: dir }
  store = new Store(':memory:')
  orchestrator = new Orchestrator({ config, store, catalog })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const POOL_OK: PoolStatus = {
  enabled: true, maxWorkers: 2, runner: 'mock', managed: [], blocked: null, blockedKind: null, nextProbeAt: null, unservable: [],
}
const stubPool = (status: Partial<PoolStatus>) => ({ status: () => ({ ...POOL_OK, ...status }) }) as unknown as WorkerPool

function client(pool?: WorkerPool) {
  const app = createApp({ config, store, catalog, pool })
  return {
    get: async (path: string) => {
      const res = await app.request(path)
      return { status: res.status, body: (await res.json()) as any }
    },
    post: async (path: string, body: unknown) => {
      const res = await app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
      return { status: res.status, body: (await res.json()) as any }
    },
  }
}

const claim = (t: Task, agentId: string) =>
  store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })!.claim.token

function deliverAndVerify(t: Task, content = `${t.title} output`) {
  store.completeStep(claim(t, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: `${t.title} summary`, content } }, 'agent:w')
  verify(t)
}

function verify(t: Task) {
  store.completeStep(claim(t, 'agent:v'), {
    status: 'delivered',
    verification: { verdict: 'pass', criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass', evidence: 'checked' })) },
  } as never, 'agent:v')
}

/** A released PRD planned into upload (brief-free task), privacy, and coach (depends on upload). */
function prd(overrides: Record<string, unknown> = {}) {
  const root = store.createTask(fullSpec({ title: 'Video feedback', role: undefined, context: [`doc:/tmp/prd.md@sha256:${'a'.repeat(64)}`] }), 'human:mike')
  orchestrator.tick()
  store.completeStep(claim(root, 'agent:p'), {
    status: 'delivered',
    plan: {
      assessment: { size: 'flat', rationale: 'all specifiable now' },
      parent: { mode: 'assemble' },
      children: [
        { ...fullSpec({ title: 'Video upload' }), key: 'upload' },
        { ...fullSpec({ title: 'Privacy notice', ...overrides }), key: 'privacy' },
        { ...fullSpec({ title: 'Coach feedback' }), key: 'coach', dependsOn: ['upload'] },
      ],
    } as never,
  }, 'agent:p')
  orchestrator.tick()
  const kids = store.listTasks({ parentId: root.id })
  const by = (k: string) => kids.find((t) => t.planKey === k)!
  return { root, upload: by('upload'), privacy: by('privacy'), coach: by('coach') }
}

const flatten = (n: any): any[] => [n, ...n.children.flatMap(flatten)]
const node = (body: any, title: string) => flatten(body.root).find((n) => n.task.title === title)

it('names the prerequisite a dependent task waits on, and the child work its parent waits on', async () => {
  const { upload, coach } = prd()
  const { status, body } = await client().get(`/api/prds/${coach.id}`)
  expect(status).toBe(200)
  const coachNode = node(body, 'Coach feedback')
  expect(coachNode.status).toEqual(expect.objectContaining({
    kind: 'prerequisite',
    reason: "Waiting on 'Video upload'",
    next: "Starts when 'Video upload' is verified",
    waitingOn: [{ id: upload.id, title: 'Video upload', state: 'ready' }],
  }))
  expect(coachNode.prerequisites).toEqual([{ id: upload.id, title: 'Video upload', state: 'ready', satisfied: false }])
  expect(body.root.status).toEqual(expect.objectContaining({ kind: 'children', reason: '0 of 3 child tasks verified' }))
  expect(body.root.status.waitingOn.map((w: any) => w.title)).toEqual(['Video upload', 'Privacy notice', 'Coach feedback'])
  expect(body.counts).toEqual(expect.objectContaining({ total: 3, waiting: 3, running: 0, needsYou: 0 }))
})

it('says a claimable task waits for capacity, and who is running a claimed one', async () => {
  const { upload, privacy } = prd()
  claim(upload, 'agent:w1')
  const { body } = await client().get(`/api/prds/${upload.id}`)
  expect(node(body, 'Video upload').status).toEqual(expect.objectContaining({ kind: 'running', label: 'Running', step: 'execute', reason: 'agent:w1 as implementer' }))
  expect(node(body, 'Privacy notice').status).toEqual(expect.objectContaining({
    kind: 'capacity', label: 'Waiting for a worker', next: 'Start one: npm run maop -- worker --roles implementer',
  }))
  void privacy
})

it('distinguishes a blocked pool and a configuration gap from a capacity wait, on the Board and the PRD view', async () => {
  const { privacy } = prd()
  const blocked = client(stubPool({ blocked: "runner 'claude' is not available on this machine", blockedKind: 'static' }))
  const view = await blocked.get(`/api/prds/${privacy.id}`)
  expect(node(view.body, 'Privacy notice').status).toEqual(expect.objectContaining({
    kind: 'pool', label: 'Worker pool blocked', reason: "runner 'claude' is not available on this machine",
  }))
  expect(view.body.pool).toEqual(expect.objectContaining({ kind: 'pool', next: 'Fix the pool configuration, then restart the orchestrator' }))
  expect(view.body.pool.tasks.map((t: any) => t.title).sort()).toEqual(['Privacy notice', 'Video upload'])
  const board = await blocked.get('/api/board')
  expect(board.body.pool.message).toContain('Worker pool blocked')
  expect(board.body.tasks.find((t: any) => t.id === privacy.id).status.kind).toBe('pool')
  expect(board.body.tasks.find((t: any) => t.id === privacy.id).prd).toEqual(expect.objectContaining({ title: 'Video feedback' }))
  // an ordinary dependency wait stays a prerequisite even while the pool is blocked
  expect(board.body.tasks.find((t: any) => t.title === 'Coach feedback').status.kind).toBe('prerequisite')

  const unservable = client(stubPool({
    unservable: [{ taskId: privacy.id, title: 'Privacy notice', step: 'execute', role: 'implementer', missing: 'no worker runs role implementer for project default' }],
  }))
  const cfg = await unservable.get(`/api/prds/${privacy.id}`)
  expect(node(cfg.body, 'Privacy notice').status).toEqual(expect.objectContaining({ kind: 'configuration', reason: 'no worker runs role implementer for project default' }))
  expect(node(cfg.body, 'Video upload').status.kind).toBe('capacity')
  expect(cfg.body.pool.kind).toBe('configuration')

  const healthy = await client(stubPool({ managed: [{ workerId: 'agent:pool-1', pid: 1, startedAt: '' }, { workerId: 'agent:pool-2', pid: 2, startedAt: '' }] })).get(`/api/prds/${privacy.id}`)
  expect(node(healthy.body, 'Privacy notice').status).toEqual(expect.objectContaining({ kind: 'capacity', reason: '2 of 2 pool workers running', next: 'Starts when a running worker finishes' }))
  expect(healthy.body.pool).toBeNull()
})

it('lists a presented task that requires acknowledgment under Needs you and counts it; acknowledging clears it and finishes the task', async () => {
  const { root, privacy } = prd({ requiresAck: true })
  deliverAndVerify(privacy)
  orchestrator.tick()
  expect(store.getTask(privacy.id)!.state).toBe('presented')
  const api = client()
  const summary = await api.get('/api/summary')
  expect(summary.body).toEqual(expect.objectContaining({ pendingDecisions: 0, awaitingAck: 1, needsYou: 1 }))
  const attention = await api.get('/api/attention')
  expect(attention.body).toEqual([expect.objectContaining({
    kind: 'ack', id: privacy.id, label: 'Awaiting your acknowledgment',
    task: expect.objectContaining({ title: 'Privacy notice' }), prd: { id: root.id, title: 'Video feedback' },
  })])
  const view = await api.get(`/api/prds/${root.id}`)
  expect(node(view.body, 'Privacy notice').status).toEqual(expect.objectContaining({ kind: 'owner', label: 'Awaiting your acknowledgment', ownerAction: { kind: 'ack', id: privacy.id, title: 'Privacy notice' } }))
  expect(view.body.needsYou).toHaveLength(1)

  expect((await api.post(`/api/tasks/${privacy.id}/ack`, { by: 'human:mike' })).status).toBe(200)
  expect(store.getTask(privacy.id)!.state).toBe('done')
  expect((await api.get('/api/summary')).body.needsYou).toBe(0)
  expect((await api.get('/api/attention')).body).toEqual([])
})

it('puts a pending decision under Needs you with its task and PRD, scoped to the PRD it belongs to', async () => {
  const { root, coach } = prd()
  const other = store.createTask(fullSpec({ title: 'Standalone' }), 'human:mike')
  store.createDecision({ taskId: coach.id, title: 'Pick a video host', requestedBy: 'agent:w' })
  store.createDecision({ taskId: other.id, title: 'Unrelated', requestedBy: 'agent:w' })
  const api = client()
  expect((await api.get('/api/summary')).body.needsYou).toBe(2)
  const view = await api.get(`/api/prds/${root.id}`)
  expect(view.body.needsYou).toEqual([expect.objectContaining({ kind: 'decision', title: 'Pick a video host', prd: { id: root.id, title: 'Video feedback' } })])
  expect(node(view.body, 'Coach feedback').status).toEqual(expect.objectContaining({ kind: 'owner', label: 'Waiting for your decision' }))
  const all = await api.get('/api/attention')
  expect(all.body.find((a: any) => a.title === 'Unrelated').prd).toBeNull()
})

it('shows each deliverable in its verified version, and says the combined result is pending until the PRD is verified', async () => {
  const { root, upload, privacy, coach } = prd()
  deliverAndVerify(privacy, 'the privacy notice')
  const api = client()
  let view = (await api.get(`/api/prds/${root.id}`)).body
  const byTitle = (title: string) => view.deliverables.find((d: any) => d.title === title)
  expect(byTitle('Privacy notice')).toEqual(expect.objectContaining({ status: 'verified', preview: 'the privacy notice', attempt: 1, kind: 'text' }))
  expect(byTitle('Privacy notice').contentSha256).toMatch(/^[0-9a-f]{64}$/)
  expect((await api.get(byTitle('Privacy notice').href)).body.delivery.artifact.content).toBe('the privacy notice')
  expect(byTitle('Video upload').status).toBe('pending')
  expect(view.combined.status).toBe('pending')

  deliverAndVerify(upload)
  orchestrator.tick()
  deliverAndVerify(store.getTask(coach.id)!)
  orchestrator.tick() // assembles the root
  expect(store.getTask(root.id)!.state).toBe('delivered')
  verify(root)
  view = (await api.get(`/api/prds/${root.id}`)).body
  expect(view.combined).toEqual(expect.objectContaining({ status: 'verified', summary: 'Assembled from 3 verified child outputs' }))
  expect(view.combined.preview).toContain('the privacy notice')
  expect(view.deliverables.every((d: any) => d.status === 'verified')).toBe(true)
})

it('task detail names its prerequisites, parent and PRD; the Board lists PRDs', async () => {
  const { root, upload, coach } = prd()
  const api = client()
  const detail = (await api.get(`/api/tasks/${coach.id}`)).body
  expect(detail.prerequisites).toEqual([expect.objectContaining({ id: upload.id, title: 'Video upload', satisfied: false })])
  expect(detail.parent).toEqual(expect.objectContaining({ id: root.id, title: 'Video feedback' }))
  expect(detail.prd).toEqual({ id: root.id, title: 'Video feedback' })
  expect(detail.status.kind).toBe('prerequisite')
  const board = (await api.get('/api/board')).body
  expect(board.prds).toEqual([expect.objectContaining({ id: root.id, title: 'Video feedback', descendants: 3, result: 'pending' })])
  expect((await api.get('/api/prds/t_nope')).status).toBe(404)
})

it('keeps new PRDs on the Board and PRD list when the record holds more than the read cap', async () => {
  const insert = store.db.transaction(() => {
    for (let i = 0; i < 2005; i++) store.createTask(fullSpec({ title: `old ${i}` }), 'human:mike', { hold: true })
  })
  insert()
  const { root } = prd()
  const api = client()
  const board = (await api.get('/api/board')).body
  expect(board.tasks.some((t: any) => t.id === root.id)).toBe(true)
  expect(board.prds.map((p: any) => p.id)).toContain(root.id)
  expect((await api.get('/api/prds')).body.map((p: any) => p.id)).toContain(root.id)
})

it('counts a PRD the same way on its Board card and its page', async () => {
  const { root, privacy, coach } = prd({ requiresAck: true })
  deliverAndVerify(privacy)
  orchestrator.tick()
  store.createDecision({ taskId: coach.id, title: 'first', requestedBy: 'agent:w' })
  store.createDecision({ taskId: coach.id, title: 'second', requestedBy: 'agent:w' })
  const api = client()
  const page = (await api.get(`/api/prds/${root.id}`)).body.counts
  const card = (await api.get('/api/prds')).body.find((p: any) => p.id === root.id)
  for (const k of ['running', 'waiting', 'needsYou', 'blocked', 'verified'] as const) expect(card[k]).toBe(page[k])
  expect(page.needsYou).toBe(2) // two tasks need the owner, however many decisions one of them has
})
