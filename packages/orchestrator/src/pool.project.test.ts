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
