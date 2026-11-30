import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, SCHEMA_VERSION, Store } from '../src/index.ts'
import {
  claimExecute,
  claimVerify,
  expectErr,
  expectOk,
  forceExpireClaim,
  fullSpec,
  GIT_ARTIFACT,
  PAST_ISO,
  readyTask, ANY_VERSION, FAIL_VERIFICATION, GIT_CHECKS } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

describe('run recording', () => {
  it('writes a run row on a delivered execute with usage persisted', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    expectOk(
      store.completeStep(exec.claim.token, {
        status: 'delivered',
        artifact: GIT_ARTIFACT, checks: GIT_CHECKS,
        usage: {
          inputTokens: 1200,
          outputTokens: 240,
          costUsd: 0.42,
          numTurns: 9,
          sessionId: 'sess-1',
          model: 'claude-opus-4',
          runner: 'sdk',
        },
      })
    )
    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    const run = runs[0]!
    expect(run.taskId).toBe(task.id)
    expect(run.claimId).toBe(exec.claim.id)
    expect(run.step).toBe('execute')
    expect(run.role).toBe('implementer')
    expect(run.agentId).toBe('agent:w1')
    expect(run.outcomeStatus).toBe('delivered')
    expect(run.transition).toBe('delivered')
    expect(run.inputTokens).toBe(1200)
    expect(run.outputTokens).toBe(240)
    expect(run.costUsd).toBeCloseTo(0.42)
    expect(run.turns).toBe(9)
    expect(run.model).toBe('claude-opus-4')
    expect(run.runner).toBe('sdk')
    expect(run.sessionId).toBe('sess-1')
    expect(run.durationMs).toBeGreaterThanOrEqual(0)

    const ev = store.listEvents({ taskId: task.id, limit: 1000 }).find((e) => e.type === EVENT.RUN_RECORDED)
    expect(ev).toBeDefined()
    expect(ev!.data.role).toBe('implementer')
    expect(ev!.data.step).toBe('execute')
    expect(ev!.data.transition).toBe('delivered')
    expect(ev!.data.costUsd).toBeCloseTo(0.42)
    expect(ev!.data.model).toBe('claude-opus-4')
  })

  it('records a stale run when a fenced write is discarded', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    forceExpireClaim(store, exec.claim.id)
    const res = store.completeStep(exec.claim.token, {
      status: 'delivered',
      artifact: GIT_ARTIFACT, checks: GIT_CHECKS,
      usage: { costUsd: 0.1, sessionId: 'sess-stale' },
    })
    expect(expectErr(res).reason).toBe('lease_expired')
    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.outcomeStatus).toBe('stale')
    expect(runs[0]!.transition).toBe('stale_discarded')
    expect(runs[0]!.costUsd).toBeCloseTo(0.1)
    expect(runs[0]!.sessionId).toBe('sess-stale')
  })

  it('records a released run with null usage on releaseClaim', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    expect(store.releaseClaim(exec.claim.token, 'agent:w1', 'shutdown')).toBe(true)
    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    const run = runs[0]!
    expect(run.outcomeStatus).toBe('released')
    expect(run.transition).toBe('shutdown')
    expect(run.costUsd).toBeNull()
    expect(run.inputTokens).toBeNull()
    expect(run.outputTokens).toBeNull()
    expect(run.model).toBeNull()
    expect(run.runner).toBeNull()
  })

  it('clamps a negative listRuns limit instead of letting SQLite treat it as unlimited', () => {
    for (let i = 0; i < 2; i++) {
      readyTask(store)
      const exec = claimExecute(store)
      expectOk(store.completeStep(exec.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    }
    expect(store.listRuns()).toHaveLength(2)
    expect(store.listRuns({ limit: -1 })).toHaveLength(1) // clamped to 1, not unlimited
  })

  it('records an expired run when the reaper reaps a stale lease', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    forceExpireClaim(store, exec.claim.id)
    expect(store.reapExpiredClaims()).toBe(1)
    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.outcomeStatus).toBe('expired')
    expect(runs[0]!.transition).toBe('lease_expired')
    expect(runs[0]!.costUsd).toBeNull()
  })
})

describe('roleStats', () => {
  it('aggregates delivered counts, verifyFail, and costPerDelivered by role', () => {
    for (const [cost, inp, outp] of [
      [0.1, 100, 10],
      [0.3, 200, 20],
    ] as const) {
      readyTask(store)
      const exec = claimExecute(store)
      expectOk(
        store.completeStep(exec.claim.token, {
          status: 'delivered',
          artifact: GIT_ARTIFACT, checks: GIT_CHECKS,
          usage: { costUsd: cost, inputTokens: inp, outputTokens: outp },
        })
      )
    }
    const verify = claimVerify(store)
    expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: FAIL_VERIFICATION,
        usage: { costUsd: 0.05 },
      })
    )

    const stats = store.roleStats()
    expect(stats.map((s) => s.role)).toEqual(['implementer', 'verifier']) // ordered by totalCostUsd DESC

    const impl = stats[0]!
    expect(impl.runs).toBe(2)
    expect(impl.executeRuns).toBe(2)
    expect(impl.verifyRuns).toBe(0)
    expect(impl.delivered).toBe(2)
    expect(impl.failed).toBe(0)
    expect(impl.totalCostUsd).toBeCloseTo(0.4)
    expect(impl.totalInputTokens).toBe(300)
    expect(impl.totalOutputTokens).toBe(30)
    expect(impl.costPerDelivered).toBeCloseTo(0.2)
    expect(impl.avgDurationMs).not.toBeNull()

    const ver = stats[1]!
    expect(ver.verifyRuns).toBe(1)
    expect(ver.verifyPass).toBe(0)
    expect(ver.verifyFail).toBe(1)
    expect(ver.delivered).toBe(0)
    expect(ver.costPerDelivered).toBeNull()
  })

  it('counts stale/released/expired runs in staleOrReleased', () => {
    readyTask(store)
    const exec = claimExecute(store)
    store.releaseClaim(exec.claim.token, 'agent:w1', 'shutdown')
    const stats = store.roleStats()
    expect(stats).toHaveLength(1)
    expect(stats[0]!.staleOrReleased).toBe(1)
    expect(stats[0]!.delivered).toBe(0)
  })

  it('orders zero-cost ties deterministically by role, role_version', () => {
    // two roles with no usage at all: total_cost_usd ties at 0
    for (const role of ['zebra', 'alpha']) {
      readyTask(store, { role })
      const exec = claimExecute(store, [role])
      expectOk(store.completeStep(exec.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    }
    const stats = store.roleStats()
    expect(stats.map((s) => s.role)).toEqual(['alpha', 'zebra'])
  })

  it('since filters out older runs', () => {
    readyTask(store)
    const exec = claimExecute(store)
    expectOk(store.completeStep(exec.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    store.db.prepare(`UPDATE runs SET created_at = ?`).run(PAST_ISO) // 60s ago
    const since = new Date(Date.now() - 30_000).toISOString()
    expect(store.roleStats({ since })).toHaveLength(0)
    expect(store.roleStats()).toHaveLength(1)
  })
})

describe('taskCost', () => {
  it('rolls up the subtree over planner-created children', () => {
    const parent = store.createTask(fullSpec({ title: 'Big feature', role: undefined }), 'orchestrator')
    store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')
    const plan = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-1', roles: ['planner'] })!
    expectOk(
      store.completeStep(plan.claim.token, {
        status: 'delivered',
        plan: {
          children: [
            fullSpec({ title: 'Child A', role: 'implementer' }),
            fullSpec({ title: 'Child B', role: 'implementer' }),
          ],
          role: 'implementer',
        },
        usage: { costUsd: 0.5, inputTokens: 50, outputTokens: 5 },
      })
    )
    const childA = store.listTasks({ parentId: parent.id })[0]!
    store.transition(childA.id, ['tasked'], 'ready', 'orchestrator')
    const exec = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], taskId: childA.id })!
    expectOk(
      store.completeStep(exec.claim.token, {
        status: 'delivered',
        artifact: GIT_ARTIFACT, checks: GIT_CHECKS,
        usage: { costUsd: 0.25, inputTokens: 30, outputTokens: 3 },
      })
    )

    const cost = store.taskCost(parent.id)!
    expect(cost.taskId).toBe(parent.id)
    expect(cost.runs).toBe(1) // the planner run on the parent itself
    expect(cost.costUsd).toBeCloseTo(0.5)
    expect(cost.inputTokens).toBe(50)
    expect(cost.outputTokens).toBe(5)
    expect(cost.subtree.tasks).toBe(3) // parent + 2 children
    expect(cost.subtree.runs).toBe(2)
    expect(cost.subtree.costUsd).toBeCloseTo(0.75)
    expect(cost.subtree.inputTokens).toBe(80)
    expect(cost.subtree.outputTokens).toBe(8)
  })

  it('returns undefined for an unknown task id', () => {
    expect(store.taskCost('t_nope')).toBeUndefined()
  })

  it('since filters self and subtree run aggregates but not the subtree task count', () => {
    const parent = store.createTask(fullSpec({ title: 'Big feature', role: undefined }), 'orchestrator')
    store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')
    const plan = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-1', roles: ['planner'] })!
    expectOk(
      store.completeStep(plan.claim.token, {
        status: 'delivered',
        plan: { children: [fullSpec({ title: 'Child A', role: 'implementer' })], role: 'implementer' },
        usage: { costUsd: 0.5, inputTokens: 50, outputTokens: 5 },
      })
    )
    const child = store.listTasks({ parentId: parent.id })[0]!
    store.transition(child.id, ['tasked'], 'ready', 'orchestrator')
    const exec = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], taskId: child.id })!
    expectOk(
      store.completeStep(exec.claim.token, {
        status: 'delivered',
        artifact: GIT_ARTIFACT, checks: GIT_CHECKS,
        usage: { costUsd: 0.25, inputTokens: 30, outputTokens: 3 },
      })
    )
    // backdate the parent's planner run past the window
    store.db.prepare(`UPDATE runs SET created_at = ? WHERE task_id = ?`).run(PAST_ISO, parent.id)
    const since = new Date(Date.now() - 30_000).toISOString()

    const filtered = store.taskCost(parent.id, { since })!
    expect(filtered.runs).toBe(0) // the parent's own run is older than since
    expect(filtered.costUsd).toBe(0)
    expect(filtered.subtree.tasks).toBe(2) // task count stays unfiltered: parent + child
    expect(filtered.subtree.runs).toBe(1) // only the child's recent run
    expect(filtered.subtree.costUsd).toBeCloseTo(0.25)
    expect(filtered.subtree.inputTokens).toBe(30)
    expect(filtered.subtree.outputTokens).toBe(3)

    // one-arg callers are untouched
    const all = store.taskCost(parent.id)!
    expect(all.runs).toBe(1)
    expect(all.subtree.runs).toBe(2)
    expect(all.subtree.costUsd).toBeCloseTo(0.75)
  })
})

describe('schema migration', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'maop-core-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('upgrades a v1 database to the current version and creates the runs table', () => {
    const dbPath = join(dir, 'maop.db')
    const s1 = new Store(dbPath)
    s1.db.prepare(`UPDATE meta SET value = '1' WHERE key = 'schema_version'`).run()
    s1.db.exec(`DROP TABLE runs`)
    s1.close()

    const s2 = new Store(dbPath)
    const version = s2.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string }
    expect(version.value).toBe(String(SCHEMA_VERSION))
    const table = s2.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'`)
      .get() as { name: string } | undefined
    expect(table?.name).toBe('runs')
    s2.close()
  })

  it('refuses to open a database newer than the code without touching it', () => {
    const dbPath = join(dir, 'maop.db')
    const s1 = new Store(dbPath)
    s1.db.prepare(`UPDATE meta SET value = '99' WHERE key = 'schema_version'`).run()
    // drop a schema table: if the refused open ran the DDL it would come back
    s1.db.exec(`DROP TABLE runs`)
    s1.close()

    expect(() => new Store(dbPath)).toThrow(new RegExp(`99.*${SCHEMA_VERSION}|${SCHEMA_VERSION}.*99`))

    const raw = new Database(dbPath)
    const table = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'`)
      .get() as { name: string } | undefined
    expect(table).toBeUndefined() // the refused open did not run any DDL
    const version = raw.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string }
    expect(version.value).toBe('99') // and did not rewrite the version
    raw.close()
  })
})
