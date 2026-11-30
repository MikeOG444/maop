// Upgrade check for projects that pin roles: a worker started by a harness that
// predates role-version reporting stays ineligible for pinned work, the
// dashboard says why, and a replacement that reports its version picks the
// waiting task up.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, VERSION_UNREPORTED, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { Worker } from '@maop/harness'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import { WorkerPool } from './pool.ts'
import { inProcessSpawn } from './pool.harness.ts'
import { ANY_VERSION, READY_HANDOFF } from '../../core/test/helpers.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const OLD = 'agent:w-1'

let dir: string
let store: Store
let catalog: Catalog
let config: MaopConfig
let pin: string
let task: Task

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-upgrade-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  config = {
    ...MaopConfigSchema.parse({ project: 'pinned', pollMs: 50, pool: { runner: 'mock', idleStopMs: 1000, pollMs: 100 } }),
    root: dir,
    catalogDir: join(dir, 'catalog'),
    workspacesDir: join(dir, 'workspaces'),
  }
  pin = catalog.getRole('implementer')!.version
  store.pinRole('implementer', pin, 'human:mike')
  // an older harness registered without role versions
  store.upsertWorker({ id: OLD, name: 'w-1', roles: ['implementer', 'verifier'], runner: 'mock', projects: ['pinned'] })
  task = store.createTask(
    { ...READY_HANDOFF, project: 'pinned', title: 'Pinned job', outcome: 'O', owner: 'human:mike', role: 'implementer', acceptanceCriteria: ['done'] },
    'human:mike'
  )
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

async function api(path: string): Promise<any> {
  return (await createApp({ config, store, catalog }).request(path)).json()
}

async function until(done: () => boolean, tick: () => void = () => {}): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out')
    tick()
    await new Promise((r) => setTimeout(r, 25))
  }
}

function executedBy(): string | undefined {
  return store.listRuns({ taskId: task.id }).find((r) => r.step === 'execute' && r.transition === 'delivered')?.agentId
}

describe('upgrade check: pinned roles and workers that predate version reporting', () => {
  it('keeps the requirement and says, on the job and the worker, that a restart or upgrade is needed', async () => {
    const orchestrator = new Orchestrator({ config, store, catalog })
    orchestrator.tick() // tasked -> ready
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: OLD, roles: ['implementer'], project: 'pinned' })).toBeNull()

    expect((await api(`/api/tasks/${task.id}`)).waitingOn).toEqual({ message: VERSION_UNREPORTED, workers: [OLD] })
    const [row] = await api('/api/workers')
    expect(row.needsUpgrade).toEqual({ message: VERSION_UNREPORTED, roles: ['implementer'] })

    orchestrator.tick()
    orchestrator.tick()
    const notes = store.listEvents({ taskId: task.id, limit: 100 }).filter((e) => e.type === EVENT.NOTE && String(e.data['text']).startsWith(VERSION_UNREPORTED))
    expect(notes).toHaveLength(1)
    expect(String(notes[0]!.data['text'])).toContain(OLD)
  })

  it('a restarted hand-started worker reports its version and picks up the waiting task', async () => {
    const orchestrator = new Orchestrator({ config, store, catalog })
    orchestrator.tick()
    store.markWorkerOffline(OLD, OLD) // the operator stops the old process ...
    const restarted = new Worker({ config, store, catalog, roles: ['implementer'], runner: 'mock', id: 'w-1', idleExitMs: 500 })
    const running = restarted.run() // ... and starts it again on the current harness
    await until(() => executedBy() !== undefined, () => orchestrator.tick())
    restarted.stop()
    await running

    expect(store.listWorkers().find((w) => w.id === OLD)!.meta['roleVersions']).toEqual(expect.objectContaining({ implementer: pin }))
    expect(executedBy()).toBe(OLD)
    expect(store.listClaims(task.id).find((c) => c.step === 'execute')!.roleVersion).toBe(pin)
    expect((await api(`/api/tasks/${task.id}`)).waitingOn).toBeNull()
  })

  it("the project's pool starts a replacement that reports its version and picks up the waiting task", async () => {
    const pooled = { ...config, pool: { ...config.pool, enabled: true } }
    const orchestrator = new Orchestrator({ config: pooled, store, catalog })
    const pool = new WorkerPool({ config: pooled, store, catalog, repoRoot: REPO_ROOT, spawnFn: inProcessSpawn(store, catalog, pooled) })
    try {
      // the old worker is idle and online, yet it is not capacity for this job
      await until(() => executedBy() !== undefined, () => {
        orchestrator.tick()
        pool.tick()
      })
    } finally {
      await pool.stop({ graceMs: 2000 })
    }
    const replacement = executedBy()!
    expect(replacement).toMatch(/^agent:pool-/)
    expect(store.listWorkers().find((w) => w.id === replacement)!.meta['roleVersions']).toEqual(expect.objectContaining({ implementer: pin }))
  })
})
