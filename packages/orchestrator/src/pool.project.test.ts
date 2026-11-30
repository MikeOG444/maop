// Regression: a planned PRD in a NAMED project. Planner children that do not
// name a project must inherit the parent's, so that project's own pool picks
// them up and finishes them. Nobody revises a task to fix its project.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, TERMINAL_STATES, type MaopConfig } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { Orchestrator } from './orchestrator.ts'
import { WorkerPool } from './pool.ts'
import { inProcessSpawn } from './pool.harness.ts'
import { READY_HANDOFF } from '../../core/test/helpers.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

let dir: string
let store: Store
let catalog: Catalog
let config: MaopConfig

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-project-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  config = {
    ...MaopConfigSchema.parse({
      project: 'acme',
      pollMs: 50,
      pool: { enabled: true, runner: 'mock', maxWorkers: 2, idleStopMs: 1000, pollMs: 100 },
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

it("a named project's pool finishes planner children that inherit the parent's project", async () => {
  const child = (title: string, extra: Record<string, unknown> = {}) => ({
    title,
    outcome: `${title} done`,
    owner: 'human:demo',
    role: 'implementer',
    acceptanceCriteria: ['it is done'],
    deliverable: 'Inline text',
    scope: { notes: 'test scope' },
    ...extra,
  })
  const parent = store.createTask(
    { ...READY_HANDOFF,
      project: 'acme',
      title: 'PRD',
      outcome: 'O',
      owner: 'human:demo',
      scope: { notes: 'test scope',
        mock: {
          plan: {
            status: 'delivered',
            plan: {
              assessment: { size: 'flat', rationale: 'three specifiable jobs' },
              parent: { mode: 'combine', role: 'implementer' },
              role: 'implementer',
              children: [child('one', { key: 'a' }), child('two', { key: 'b' }), child('three', { key: 'c', dependsOn: ['a', 'b'] })],
            },
          },
        },
      },
    },
    'human:demo'
  )

  const orchestrator = new Orchestrator({ config, store, catalog })
  const pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT, spawnFn: inProcessSpawn(store, catalog, config) })
  const deadline = Date.now() + 20_000
  const tree = () => [store.getTask(parent.id)!, ...store.listTasks({ parentId: parent.id })]
  try {
    while (Date.now() < deadline) {
      orchestrator.tick()
      pool.tick()
      const tasks = tree()
      if (tasks.length === 4 && tasks.every((t) => TERMINAL_STATES.includes(t.state)) && pool.status().managed.length === 0) break
      await new Promise((r) => setTimeout(r, 25))
    }
  } finally {
    await pool.stop({ graceMs: 2000 })
  }

  const tasks = tree()
  expect(tasks.map((t) => [t.title, t.project, t.state])).toEqual([
    ['PRD', 'acme', 'done'],
    ['one', 'acme', 'done'],
    ['two', 'acme', 'done'],
    ['three', 'acme', 'done'],
  ])
  // nobody corrected a project: every task is still at its first revision
  expect(tasks.every((t) => t.revision === 1)).toBe(true)
  expect(store.listEvents({ limit: 1000 }).some((e) => e.type === EVENT.TASK_REVISED)).toBe(false)
  // and the work was done by this project's own pool workers
  const agents = new Set(tasks.flatMap((t) => store.listRuns({ taskId: t.id }).map((r) => r.agentId)))
  expect([...agents].every((a) => a.startsWith('agent:pool-'))).toBe(true)
  for (const w of store.listWorkers()) expect(w.meta['projects']).toEqual(['acme'])
}, 30_000)

// The pool serves every active registered project, not just config.project:
// one pool finishes PRDs in two projects, its workers register both, and an
// archived project's queued work is reported (never silently served).
const leaf = (project: string, title: string) => ({
  ...READY_HANDOFF,
  project,
  title,
  outcome: `${title} done`,
  owner: 'human:demo',
  role: 'implementer',
  acceptanceCriteria: ['it is done'],
  deliverable: 'Inline text',
  scope: { notes: 'test scope' },
})

it('serves every active project: work in two projects finishes, workers register both', async () => {
  store.projects.registerLegacy('acme')
  store.projects.register({ id: 'beta', name: 'Beta', path: null, source: 'created' }, 'human:demo')
  const a = store.createTask(leaf('acme', 'in acme'), 'human:demo')
  const b = store.createTask(leaf('beta', 'in beta'), 'human:demo')
  const spawned: string[][] = []
  const inner = inProcessSpawn(store, catalog, config)
  const spawnFn = ((cmd: string, args: readonly string[], opts: { cwd?: string }) => {
    spawned.push([...args])
    return (inner as unknown as (c: string, a: readonly string[], o: { cwd?: string }) => unknown)(cmd, args, opts)
  }) as unknown as typeof inner
  const orchestrator = new Orchestrator({ config, store, catalog })
  const pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT, spawnFn })
  expect(pool.servedProjects().sort()).toEqual(['acme', 'beta'])
  const deadline = Date.now() + 20_000
  try {
    while (Date.now() < deadline) {
      orchestrator.tick()
      pool.tick()
      if ([a, b].every((t) => TERMINAL_STATES.includes(store.getTask(t.id)!.state)) && pool.status().managed.length === 0) break
      await new Promise((r) => setTimeout(r, 25))
    }
  } finally {
    await pool.stop({ graceMs: 2000 })
  }
  expect(store.getTask(a.id)!.state).toBe('done')
  expect(store.getTask(b.id)!.state).toBe('done')
  expect(spawned.length).toBeGreaterThan(0)
  for (const args of spawned) {
    expect(args).not.toContain('--project')
    expect(args[args.indexOf('--projects') + 1]).toBe('@active')
  }
  for (const w of store.listWorkers()) expect([...(w.meta['projects'] as string[])].sort()).toEqual(['acme', 'beta'])
}, 30_000)

it('an archived project gets no workers; its queued work is reported, not served', () => {
  store.projects.registerLegacy('acme')
  store.projects.register({ id: 'old', name: 'Old', path: null, source: 'created' }, 'human:demo')
  store.projects.archive('old', 'human:demo')
  // queued before the archive in real life (archive refuses unfinished work); recorded directly here
  const t = store.createTask(leaf('old', 'stranded'), 'human:demo')
  store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(t.id)
  let spawns = 0
  const pool = new WorkerPool({
    config, store, catalog, repoRoot: REPO_ROOT,
    spawnFn: ((..._a: unknown[]) => {
      spawns += 1
      throw new Error('must not spawn')
    }) as never,
  })
  expect(pool.servedProjects()).toEqual(['acme'])
  pool.tick()
  expect(spawns).toBe(0)
  const u = pool.status().unservable
  expect(u.map((x) => x.taskId)).toEqual([t.id])
  expect(u[0]!.missing).toMatch(/project old is archived/)
  expect(u[0]!.missing).toMatch(/maop projects unarchive old/)
  // and the explanation is on the task's record, once
  pool.tick()
  const notes = store.listEvents({ taskId: t.id, limit: 100 }).filter((e) => e.type === EVENT.NOTE)
  expect(notes).toHaveLength(1)
})

it('a project created after the workers started is served by the running workers, without a respawn', async () => {
  store.projects.registerLegacy('acme')
  const first = store.createTask(leaf('acme', 'first'), 'human:demo')
  let spawns = 0
  const inner = inProcessSpawn(store, catalog, { ...config, pool: { ...config.pool, idleStopMs: 10_000 } })
  const spawnFn = ((cmd: string, args: readonly string[], opts: { cwd?: string }) => {
    spawns += 1
    return (inner as unknown as (c: string, a: readonly string[], o: { cwd?: string }) => unknown)(cmd, args, opts)
  }) as unknown as typeof inner
  const cfg = { ...config, pool: { ...config.pool, maxWorkers: 2, idleStopMs: 10_000 } }
  const orchestrator = new Orchestrator({ config: cfg, store, catalog })
  const pool = new WorkerPool({ config: cfg, store, catalog, repoRoot: REPO_ROOT, spawnFn })
  const run = async (until: () => boolean, ms: number) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline && !until()) {
      orchestrator.tick()
      pool.tick()
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  try {
    await run(() => store.getTask(first.id)!.state === 'done', 15_000)
    expect(store.getTask(first.id)!.state).toBe('done')
    const before = spawns
    // a new project appears while the (idle, long-lived) workers are still up
    store.projects.register({ id: 'late', name: 'Late', path: null, source: 'created' }, 'human:demo')
    const late = store.createTask(leaf('late', 'late work'), 'human:demo')
    await run(() => store.getTask(late.id)!.state === 'done', 10_000)
    expect(store.getTask(late.id)!.state).toBe('done')
    expect(spawns).toBe(before)
    for (const w of store.listWorkers().filter((w) => w.status === 'online')) expect(w.meta['projects']).toContain('late')
  } finally {
    await pool.stop({ graceMs: 2000 })
  }
}, 40_000)
