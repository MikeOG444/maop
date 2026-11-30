import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import { ANY_VERSION, fullSpec } from '../../core/test/helpers.ts'

let dir: string
let store: Store
let app: ReturnType<typeof createApp>
let orchestrator: Orchestrator
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-tree-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  const catalog = loadCatalog(join(dir, 'catalog'))
  const config = { ...MaopConfigSchema.parse({}), root: dir }
  store = new Store(':memory:')
  app = createApp({ config, store, catalog })
  orchestrator = new Orchestrator({ config, store, catalog })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const claim = (t: Task, agentId: string) =>
  store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })!.claim.token
const get = async (path: string) => {
  const res = await app.request(path)
  return { status: res.status, body: (await res.json()) as any }
}

function tree() {
  const root = store.createTask(fullSpec({ title: 'Video feedback', role: undefined }), 'human:mike')
  orchestrator.tick()
  store.completeStep(claim(root, 'agent:p'), {
    status: 'delivered',
    plan: {
      assessment: { size: 'oversized', rationale: 'upload needs its own plan' },
      parent: { mode: 'assemble' },
      children: [
        { ...fullSpec({ title: 'Video upload', role: undefined, deliverable: '' }), key: 'upload' },
        { ...fullSpec({ title: 'Privacy notice' }), key: 'privacy' },
        { ...fullSpec({ title: 'Coach feedback' }), key: 'coach', dependsOn: ['upload'] },
      ],
    } as never,
  }, 'agent:p')
  orchestrator.tick()
  const kids = store.listTasks({ parentId: root.id })
  const by = (k: string) => kids.find((t) => t.planKey === k)!
  return { root, upload: by('upload'), privacy: by('privacy'), coach: by('coach') }
}

it('GET /api/tasks/:id/tree returns the whole tree from any node, with kinds, depths, plans and waits', async () => {
  const { root, upload, privacy, coach } = tree()
  const { status, body } = await get(`/api/tasks/${coach.id}/tree`)
  expect(status).toBe(200)
  expect(body.task).toEqual(expect.objectContaining({ id: root.id, kind: 'root', depth: 0 }))
  expect(body.plan).toEqual(expect.objectContaining({ size: 'oversized', rationale: 'upload needs its own plan', status: 'applied' }))
  const byTitle = Object.fromEntries(body.children.map((n: any) => [n.task.title, n]))
  expect(byTitle['Video upload'].task).toEqual(expect.objectContaining({ id: upload.id, kind: 'brief', depth: 1 }))
  expect(byTitle['Privacy notice'].task.kind).toBe('task')
  expect(byTitle['Coach feedback'].waitingOn).toEqual([{ id: upload.id, title: 'Video upload', state: upload.state }])
  expect(byTitle['Privacy notice'].waitingOn).toEqual([])
  void privacy
})

it('shows pending decisions and the verified result on their nodes; the result link resolves', async () => {
  const { root, privacy, coach } = tree()
  store.completeStep(claim(privacy, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: 'notice', content: 'the notice' } }, 'agent:w')
  store.completeStep(claim(privacy, 'agent:v'), {
    status: 'delivered',
    verification: { verdict: 'pass', criteria: store.getTask(privacy.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass', evidence: 'read it' })) },
  } as never, 'agent:v')
  store.createDecision({ taskId: coach.id, title: 'Pick a video host', requestedBy: 'agent:w' })
  const { body } = await get(`/api/tasks/${root.id}/tree`)
  const byTitle = Object.fromEntries(body.children.map((n: any) => [n.task.title, n]))
  expect(byTitle['Coach feedback'].pendingDecisions).toEqual([expect.objectContaining({ title: 'Pick a video host' })])
  const verified = byTitle['Privacy notice'].verified
  expect(verified).toEqual(expect.objectContaining({ href: `/api/deliveries/${verified.deliveryId}` }))
  const resolved = await get(verified.href)
  expect(resolved.body.delivery.artifact.content).toBe('the notice')
})

it('GET /api/trees lists planned roots with state counts; unknown ids are 404', async () => {
  const { root } = tree()
  store.createTask(fullSpec({ title: 'Unplanned standalone' }), 'human:mike')
  const { body } = await get('/api/trees')
  expect(body).toEqual([expect.objectContaining({ id: root.id, title: 'Video feedback', descendants: 3 })])
  expect(body[0].counts.tasked + body[0].counts.ready + body[0].counts.planning).toBe(3)
  expect((await get('/api/tasks/t_nope/tree')).status).toBe(404)
})
