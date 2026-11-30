// Interruptions stay on their branch: a decision, a blocker and a planning
// limit each stop only their own branch, independent work keeps moving,
// resolving the decision resumes that branch without touching completed
// siblings, and replanning the root creates no duplicate children.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import { WorkerPool } from './pool.ts'
import { inProcessSpawn } from './pool.harness.ts'
import { READY_HANDOFF } from '../../core/test/helpers.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const OWNER = 'human:demo'
let dir: string
let store: Store
let catalog: Catalog
let config: MaopConfig
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-interrupt-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  config = {
    ...MaopConfigSchema.parse({
      project: 'launch',
      pollMs: 50,
      planning: { maxDepth: 2 },
      pool: { enabled: true, runner: 'mock', maxWorkers: 2, idleStopMs: 1500, pollMs: 100 },
    }),
    root: dir,
    catalogDir: join(dir, 'catalog'),
    workspacesDir: join(dir, 'workspaces'),
  }
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const task = (key: string, title: string, mock: Record<string, unknown> = {}) => ({
  ...READY_HANDOFF, key, kind: 'task', title, outcome: `${title} done`, owner: OWNER, role: 'implementer', scope: { notes: 'test scope', mock },
})
const brief = (key: string, title: string, mock: Record<string, unknown>) => ({
  ...READY_HANDOFF, key, kind: 'brief', title, outcome: `${title} planned`, owner: OWNER, deliverable: '', scope: { notes: 'test scope', mock },
})
const delivered = { status: 'delivered', artifact: { kind: 'text', summary: 'done', content: 'the work' } }

it('a decision, a blocker and a planning limit stay on their branches; independent work continues', async () => {
  const rootPlan = {
    status: 'delivered',
    plan: {
      assessment: { size: 'oversized', rationale: 'C needs its own plan' },
      parent: { mode: 'assemble' },
      children: [
        task('a', 'Send the launch email', {
          execute: { status: 'awaiting_approval', approval: { title: 'Send the launch email?', description: 'External message', kind: 'external_action' } },
          afterApproval: delivered,
        }),
        task('b', 'Translate the FAQ', { execute: { status: 'blocked', blocker: { reason: 'missing source material: the FAQ text', needs: 'the FAQ' } } }),
        brief('c', 'Video upload', {
          plan: { status: 'delivered', plan: { assessment: { size: 'oversized', rationale: 'deeper' }, parent: { mode: 'assemble' }, children: [brief('c1', 'Too deep', {})] } },
        }),
        task('d', 'Privacy notice', { execute: delivered }),
      ],
    },
  }
  const root = store.createTask({ ...READY_HANDOFF, project: 'launch', title: 'Launch', outcome: 'O', owner: OWNER, scope: { notes: 'launch', mock: { plan: rootPlan } } }, OWNER)
  const orchestrator = new Orchestrator({ config, store, catalog })
  const pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT, spawnFn: inProcessSpawn(store, catalog, config) })
  const app = createApp({ config, store, catalog, pool })
  const kid = (key: string): Task => store.listTasks({ parentId: root.id }).find((k) => k.planKey === key)!
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 20_000
    while (!done()) {
      if (Date.now() > deadline) throw new Error('timed out: ' + store.descendants(root.id).map((t) => `${t.title}=${t.state}`).join(', '))
      orchestrator.tick()
      pool.tick()
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  try {
    await until(() => store.listTasks({ parentId: root.id }).length === 4 && kid('d').state === 'done' && kid('a').state === 'awaiting_approval' && kid('b').state === 'blocked' && kid('c').state === 'blocked')

    // each interruption shows why, on its own branch
    expect(kid('b').blockedReason).toBe('missing source material: the FAQ text')
    expect(kid('c').blockedReason).toMatch(/^Planning stopped: planning\.maxDepth \(2\)/)
    const decisions = (await (await app.request('/api/decisions?status=pending')).json()) as { id: string; taskId: string; title: string }[]
    expect(decisions).toEqual([expect.objectContaining({ taskId: kid('a').id, title: 'Send the launch email?' })])
    expect(store.getTask(root.id)!.state).toBe('tasked') // the root waits
    const tree = (await (await app.request(`/api/tasks/${root.id}/tree`)).json()) as { children: { task: { planKey: string; state: string }; pendingDecisions: unknown[] }[] }
    expect(Object.fromEntries(tree.children.map((n) => [n.task.planKey, n.task.state]))).toEqual({ a: 'awaiting_approval', b: 'blocked', c: 'blocked', d: 'done' })
    expect(tree.children.find((n) => n.task.planKey === 'a')!.pendingDecisions).toHaveLength(1)

    // resolving the decision resumes ONLY that branch
    const d = kid('d')
    const before = { revision: d.revision, state: d.state, delivery: store.latestDelivery(d.id)!.id, verification: store.listVerifications(d.id).at(-1)!.id }
    store.resolveDecision(decisions[0]!.id, 'approved', OWNER, 'go')
    await until(() => kid('a').state === 'done')
    const after = kid('d')
    expect({ revision: after.revision, state: after.state, delivery: store.latestDelivery(d.id)!.id, verification: store.listVerifications(d.id).at(-1)!.id }).toEqual(before)

    // retrying the root's plan creates no duplicate children
    const ids = store.listTasks({ parentId: root.id }).map((k) => [k.planKey, k.id, k.state]).sort()
    expect(store.requestReplan(root.id, OWNER, 'retry the plan')!.state).toBe('planning')
    await until(() => store.listPlans(root.id).length === 2)
    expect(store.listPlans(root.id).map((p) => p.status)).toEqual(['applied', 'replayed'])
    expect(store.listTasks({ parentId: root.id }).map((k) => [k.planKey, k.id, k.state]).sort()).toEqual(ids)
  } finally {
    await pool.stop({ graceMs: 2000 })
  }
}, 60_000)
