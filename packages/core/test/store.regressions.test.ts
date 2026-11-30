import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENT, Store, type Assignment, type Task } from '../src/index.ts'
import {
  claimExecute,
  claimRow,
  claimVerify,
  clearRunAfter,
  driveToDelivered,
  expectErr,
  expectOk,
  forceExpireClaim,
  fullSpec,
  GIT_ARTIFACT,
  readyTask, ANY_VERSION, FAIL_VERIFICATION, PASS_VERIFICATION, GIT_CHECKS } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  vi.restoreAllMocks()
  store.close()
})

/** Create a role-less task, route it to planning, and claim it as the planner. */
function planningClaim(store: Store, overrides: Parameters<typeof fullSpec>[0] = {}): { task: Task; asg: Assignment } {
  const task = store.createTask(fullSpec({ role: undefined, ...overrides }), 'orchestrator')
  store.transition(task.id, ['tasked'], 'planning', 'orchestrator')
  const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-1', roles: ['planner'] })
  if (!asg) throw new Error('expected a planner claim')
  expect(asg.task.id).toBe(task.id)
  return { task, asg }
}

describe('planner requeue paths return role-less tasks to planning, never to unclaimable ready', () => {
  it('releaseClaim on a planner claim requeues to planning with the attempt refunded', () => {
    const { task, asg } = planningClaim(store)
    expect(store.releaseClaim(asg.claim.token, 'agent:planner-1', 'shutdown')).toBe(true)

    const after = store.getTask(task.id)!
    expect(after.state).toBe('planning')
    expect(after.attempts).toBe(0)

    // and the planner can pick the task up again
    const again = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-2', roles: ['planner'] })
    expect(again?.task.id).toBe(task.id)
  })

  it('lease expiry on a planner claim requeues to planning (non-final attempt)', () => {
    const { task, asg } = planningClaim(store, { maxAttempts: 3 })
    forceExpireClaim(store, asg.claim.id)
    expect(store.reapExpiredClaims()).toBe(1)

    const after = store.getTask(task.id)!
    expect(after.state).toBe('planning')
    expect(after.runAfter).not.toBeNull()

    clearRunAfter(store, task.id)
    const again = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-2', roles: ['planner'] })
    expect(again?.task.id).toBe(task.id)
  })

  it('a failed planner run with attempts left requeues to planning with backoff', () => {
    const { task, asg } = planningClaim(store, { maxAttempts: 3 })
    const res = expectOk(store.completeStep(asg.claim.token, { status: 'failed', notes: 'planner crashed' }))
    expect(res.transition).toBe('retry')

    const after = store.getTask(task.id)!
    expect(after.state).toBe('planning')
    expect(after.runAfter).not.toBeNull()

    clearRunAfter(store, task.id)
    const again = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-2', roles: ['planner'] })
    expect(again?.task.id).toBe(task.id)
    expect(again!.claim.attempt).toBe(2)
  })

  it('approving a decision raised by the planner resumes the role-less task to planning', () => {
    const { task, asg } = planningClaim(store)
    expectOk(
      store.completeStep(asg.claim.token, {
        status: 'awaiting_approval',
        approval: { title: 'Owner must choose the split', description: 'two viable decompositions', kind: 'decision' },
      })
    )
    expect(store.getTask(task.id)!.state).toBe('awaiting_approval')

    const decision = store.listDecisions({ status: 'pending', taskId: task.id })[0]!
    store.resolveDecision(decision.id, 'approved', 'human:mike', 'option A')

    const after = store.getTask(task.id)!
    expect(after.state).toBe('planning')

    const again = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-2', roles: ['planner'] })
    expect(again?.task.id).toBe(task.id)
  })

  it('a task WITH a role still requeues to ready on these paths', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.releaseClaim(asg.claim.token, 'agent:w1', 'shutdown')).toBe(true)
    expect(store.getTask(task.id)!.state).toBe('ready')
  })
})

describe('reviseTask invalidates active claims (no wedged dispatch)', () => {
  it('revising an executing task releases the claim, refunds the attempt, and the old token is dead', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.getTask(task.id)!.attempts).toBe(1)

    const revised = store.reviseTask(task.id, { outcome: 'Changed scope entirely' }, 'rescope', 'human:mike')!
    expect(revised.state).toBe('tasked')
    expect(revised.attempts).toBe(0) // the in-flight attempt was refunded
    expect(claimRow(store, asg.claim.id).status).toBe('released')
    const released = store.listEvents({ taskId: task.id, limit: 1000 }).find((e) => e.type === EVENT.CLAIM_RELEASED)
    expect(released?.data.reason).toBe('task revised')

    // the stale worker's token is dead
    expect(store.heartbeatClaim(asg.claim.token)).toBe(false)
    const late = expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(late.reason).toBe('stale_token')

    // and claiming the revised task works — the active-claim index is clear
    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')
    const next = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w2', roles: ['implementer'] })
    expect(next?.task.id).toBe(task.id)
    expect(next!.claim.attempt).toBe(1)
    expect(next!.task.revision).toBe(2)
  })

  it('revising a verifying task releases the verify claim too', () => {
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    store.reviseTask(task.id, { priority: 9 }, 'bump', 'human:mike')
    expect(claimRow(store, verify.claim.id).status).toBe('released')
    expect(store.getTask(task.id)!.state).toBe('tasked')
  })

  it('completeStep on a task that moved on retires the claim instead of leaving it active', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    // raw transition: moves the task on without touching the claim
    // (cancelTask would retire it itself)
    store.transition(task.id, ['executing'], 'blocked', 'human:mike', { blockedReason: 'overtaken' })

    const res = expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(res.reason).toBe('bad_state')
    expect(claimRow(store, asg.claim.id).status).toBe('released') // not 'active': cannot block future claims
  })
})

describe('claim retirement records a run (telemetry survives revise/cancel/supersede)', () => {
  it('reviseTask releasing an active execute claim records a released run', () => {
    const task = readyTask(store)
    claimExecute(store)
    store.reviseTask(task.id, { outcome: 'Changed scope entirely' }, 'rescope', 'human:mike')
    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.outcomeStatus).toBe('released')
    expect(runs[0]!.transition).toBe('task_revised')
    expect(runs[0]!.costUsd).toBeNull()
  })

  it('cancelTask mid-execute retires the claim, refunds the attempt, and records a run', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.getTask(task.id)!.attempts).toBe(1)

    const canceled = store.cancelTask(task.id, 'human:mike', 'no longer needed')!
    expect(canceled.state).toBe('canceled')
    expect(canceled.attempts).toBe(0) // the in-flight execute attempt was refunded
    expect(claimRow(store, asg.claim.id).status).toBe('released')
    const released = store.listEvents({ taskId: task.id, limit: 1000 }).find((e) => e.type === EVENT.CLAIM_RELEASED)
    expect(released?.data.reason).toBe('task canceled')

    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.outcomeStatus).toBe('released')
    expect(runs[0]!.transition).toBe('task_canceled')

    // the stale worker's token is dead
    expect(store.heartbeatClaim(asg.claim.token)).toBe(false)
    expect(expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS })).reason).toBe(
      'stale_token'
    )
  })

  it('supersedeTask mid-execute retires the claim and records a run', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    const replacement = store.createTask(fullSpec({ title: 'v2' }), 'orchestrator')

    const superseded = store.supersedeTask(task.id, replacement.id, 'orchestrator')!
    expect(superseded.state).toBe('superseded')
    expect(superseded.supersededBy).toBe(replacement.id)
    expect(claimRow(store, asg.claim.id).status).toBe('released')

    const runs = store.listRuns({ taskId: task.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.outcomeStatus).toBe('released')
    expect(runs[0]!.transition).toBe('task_superseded')
  })
})

describe('createTask hold option (intake parking)', () => {
  it('hold parks a complete spec in intake as a draft; revising keeps it there, only a release moves it out', () => {
    const t = store.createTask(fullSpec(), 'human:mike', { hold: true })
    expect(t.state).toBe('intake')
    const created = store.listEvents({ taskId: t.id, limit: 10 }).find((e) => e.type === EVENT.TASK_CREATED)
    expect(created?.data.hold).toBe(true)
    expect(created?.data.state).toBe('intake')
    expect(store.isDraft(t.id)).toBe(true)

    // revising a complete draft (maop task revise) must not skip the release path
    const revised = store.reviseTask(t.id, { priority: 1 }, 'edit the draft', 'human:mike')!
    expect(revised.state).toBe('intake')
    expect(store.isDraft(t.id)).toBe(true)
    // the release (intake.ts releaseDraft) dispatches it
    const released = store.reviseTask(t.id, {}, 'released', 'human:mike', { release: true })!
    expect(released.state).toBe('tasked')
    expect(store.isDraft(t.id)).toBe(false)
  })

  it('a task in intake that is not a draft (an incomplete handoff) still leaves intake once revised complete', () => {
    const t = store.createTask(fullSpec({ owner: '' }), 'human:mike')
    expect(t.state).toBe('intake')
    expect(store.isDraft(t.id)).toBe(false)
    expect(store.reviseTask(t.id, { owner: 'human:mike' }, 'owner named', 'human:mike')!.state).toBe('tasked')
    // and one held later for an incomplete handoff is not a draft either
    const h = store.createTask(fullSpec(), 'human:mike', { hold: true })
    store.reviseTask(h.id, {}, 'released', 'human:mike', { release: true })
    store.transition(h.id, ['tasked'], 'intake', 'orchestrator', { data: { reason: 'handoff_incomplete' } })
    expect(store.isDraft(h.id)).toBe(false)
    expect(store.reviseTask(h.id, { priority: 2 }, 'fixed', 'human:mike')!.state).toBe('tasked')
  })

  it('a scope patch that names no repository keeps the project repository', () => {
    store.projects.register({ id: 'app', name: 'App', path: '/repos/app', source: 'opened' }, 'human:mike')
    const t = store.createTask(fullSpec({ project: 'app' }), 'human:mike', { hold: true })
    expect(t.scope.repo).toBe('/repos/app')
    const revised = store.reviseTask(t.id, { scope: { notes: 'only src/' } }, 'narrow the scope', 'human:mike')!
    expect(revised.scope).toEqual({ notes: 'only src/', repo: '/repos/app' })
    // an explicit other repository is kept
    expect(store.reviseTask(t.id, { scope: { notes: 'n', repo: '/elsewhere' } }, 'other repo', 'human:mike')!.scope.repo).toBe('/elsewhere')
  })

  it('two-arg callers are untouched: a complete spec still lands in tasked without hold', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    expect(t.state).toBe('tasked')
    const created = store.listEvents({ taskId: t.id, limit: 10 }).find((e) => e.type === EVENT.TASK_CREATED)
    expect(created?.data.hold).toBeUndefined()
  })
})

describe('write transactions are immediate (no SQLITE_BUSY_SNAPSHOT under a concurrent writer)', () => {
  let dir: string
  let fileStore: Store
  let other: Database.Database

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'maop-core-test-'))
    fileStore = new Store(join(dir, 'maop.db'))
    other = new Database(join(dir, 'maop.db'))
    other.pragma('journal_mode = WAL')
    other.pragma('busy_timeout = 100')
  })

  afterEach(() => {
    other.close()
    fileStore.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Try to commit from the second connection; under BEGIN IMMEDIATE the store already holds the write lock. */
  function probe(key: string): Error | null {
    try {
      other.prepare(`INSERT INTO meta(key, value) VALUES(?, 'probe')`).run(key)
      return null
    } catch (err) {
      return err as Error
    }
  }

  it('claimNext holds the write lock across its read phase: a racing writer waits instead of poisoning the snapshot', () => {
    const task = readyTask(fileStore)
    let probeError: Error | null | undefined
    vi.spyOn(fileStore, 'depsSatisfied').mockImplementation(() => {
      // runs between claimNext's SELECT and its UPDATE, inside the transaction.
      // With the old deferred transaction this commit succeeded and claimNext
      // then threw SQLITE_BUSY_SNAPSHOT on its UPDATE.
      probeError ??= probe('claim-probe')
      return true
    })

    const asg = fileStore.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
    expect(asg?.task.id).toBe(task.id)
    expect(fileStore.getTask(task.id)!.state).toBe('executing')
    // the competing writer was made to wait (and timed out) rather than sneaking in
    expect(probeError).toBeInstanceOf(Error)
    expect((probeError as Error & { code?: string }).code).toBe('SQLITE_BUSY')
  })

  it('completeStep holds the write lock across its read phase: the delivery is recorded despite a racing writer', () => {
    const task = readyTask(fileStore)
    const asg = fileStore.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })!
    const original = Store.prototype.getTask.bind(fileStore)
    let probeError: Error | null | undefined
    vi.spyOn(fileStore, 'getTask').mockImplementation((id: string) => {
      // first getTask inside completeStep's transaction, after the claim SELECT
      probeError ??= probe('complete-probe')
      return original(id)
    })

    const res = expectOk(fileStore.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(res.transition).toBe('delivered')
    vi.restoreAllMocks()
    expect(fileStore.getTask(task.id)!.state).toBe('delivered')
    expect(fileStore.listDeliveries(task.id)).toHaveLength(1)
    expect(probeError).toBeInstanceOf(Error)
    expect((probeError as Error & { code?: string }).code).toBe('SQLITE_BUSY')
  })
})

describe('verify attempts are counted, backed off, and capped', () => {
  it('an inconclusive verification consumes a verify attempt and sets a backoff', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 3 })
    const verify = claimVerify(store)
    expect(verify.claim.attempt).toBe(1)
    const res = expectOk(store.completeStep(verify.claim.token, { status: 'failed', notes: 'verifier crashed' }))
    expect(res.transition).toBe('verify_retry')

    const after = store.getTask(task.id)!
    expect(after.state).toBe('delivered')
    expect(after.verifyAttempts).toBe(1)
    expect(after.runAfter).not.toBeNull() // no more immediate hot re-claim
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v1', roles: ['verifier'] })).toBeNull()
  })

  it('after maxAttempts inconclusive verifications the task is blocked for a human', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 2 })
    for (let round = 1; round <= 2; round += 1) {
      clearRunAfter(store, task.id)
      const verify = claimVerify(store)
      expect(verify.claim.attempt).toBe(round)
      const res = expectOk(store.completeStep(verify.claim.token, { status: 'failed', notes: 'still crashing' }))
      if (round < 2) expect(res.transition).toBe('verify_retry')
      else expect(res.transition).toBe('verify_blocked')
    }
    const after = store.getTask(task.id)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('verification could not complete after 2 attempts')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v1', roles: ['verifier'] })).toBeNull()
  })

  it('verify lease expiry backs off below the cap and blocks at the cap', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 2 })
    const first = claimVerify(store)
    forceExpireClaim(store, first.claim.id)
    expect(store.reapExpiredClaims()).toBe(1)
    let after = store.getTask(task.id)!
    expect(after.state).toBe('delivered')
    expect(after.runAfter).not.toBeNull()

    clearRunAfter(store, task.id)
    const second = claimVerify(store)
    expect(second.claim.attempt).toBe(2)
    forceExpireClaim(store, second.claim.id)
    expect(store.reapExpiredClaims()).toBe(1)
    after = store.getTask(task.id)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('verification could not complete after 2 attempts')
  })

  it('a new delivery resets the verify budget', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 3 })
    // one inconclusive round
    const v1 = claimVerify(store)
    expectOk(store.completeStep(v1.claim.token, { status: 'failed', notes: 'flaky' }))
    expect(store.getTask(task.id)!.verifyAttempts).toBe(1)

    // then a recorded fail verdict sends the task to rework
    clearRunAfter(store, task.id)
    const v2 = claimVerify(store)
    expectOk(
      store.completeStep(v2.claim.token, {
        status: 'delivered',
        verification: FAIL_VERIFICATION,
      })
    )
    expect(store.getTask(task.id)!.state).toBe('ready')

    // redelivery starts verification fresh
    clearRunAfter(store, task.id)
    const redo = claimExecute(store)
    expectOk(store.completeStep(redo.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(store.getTask(task.id)!.verifyAttempts).toBe(0)
    expect(claimVerify(store).claim.attempt).toBe(1)
  })
})

describe('reviseTask re-evaluates spec completeness (intake gate)', () => {
  it('a partial revision of an intake task stays in intake', () => {
    const t = store.createTask(fullSpec({ outcome: '', owner: '' }), 'human:mike')
    expect(t.state).toBe('intake')
    const revised = store.reviseTask(t.id, { priority: 5 }, 'bump priority', 'human:mike')!
    expect(revised.state).toBe('intake')
    expect(revised.priority).toBe(5)
  })

  it('a revision that completes the spec moves it to tasked', () => {
    const t = store.createTask(fullSpec({ outcome: '' }), 'human:mike')
    expect(t.state).toBe('intake')
    const revised = store.reviseTask(t.id, { outcome: 'Widget works offline' }, 'fill in outcome', 'human:mike')!
    expect(revised.state).toBe('tasked')
  })
})

describe('planning rounds do not consume execute attempts', () => {
  it('a successful planned transition refunds the planner claim attempt', () => {
    const { task, asg } = planningClaim(store)
    const res = expectOk(
      store.completeStep(asg.claim.token, {
        status: 'delivered',
        plan: { children: [], role: 'implementer' },
      })
    )
    expect(res.transition).toBe('planned')
    const planned = store.getTask(task.id)!
    expect(planned.state).toBe('tasked')
    expect(planned.attempts).toBe(0) // the planning round is free

    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')
    const exec = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
    expect(exec?.task.id).toBe(task.id)
    expect(exec!.claim.attempt).toBe(1) // the first REAL execution is attempt 1
  })

  it('a failed planner run still consumes an attempt (a broken planner caps out)', () => {
    const { task } = planningClaim(store, { maxAttempts: 1 })
    const asg = store.listClaims(task.id)[0]!
    const res = expectOk(store.completeStep(asg.token, { status: 'failed', notes: 'planner broke' }))
    expect(res.transition).toBe('failed')
    expect(store.getTask(task.id)!.state).toBe('failed')
  })
})

describe('the planner can plan while deps run', () => {
  it('a planning task with unmet deps is still claimable by the planner', () => {
    const dep = store.createTask(fullSpec({ title: 'dependency' }), 'orchestrator') // tasked: not satisfied
    const task = store.createTask(fullSpec({ title: 'dependent', role: undefined, deps: [dep.id] }), 'orchestrator')
    store.transition(task.id, ['tasked'], 'planning', 'orchestrator')

    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-1', roles: ['planner'] })
    expect(asg?.task.id).toBe(task.id)
    expect(asg!.claim.role).toBe('planner')
  })

  it('real execution is still gated on deps', () => {
    const dep = store.createTask(fullSpec({ title: 'dependency' }), 'orchestrator')
    const task = store.createTask(fullSpec({ title: 'dependent', deps: [dep.id] }), 'orchestrator')
    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()
  })
})

describe('supersedeTask is atomic', () => {
  it('writes the state, the pointer, and the event together; the event carries byTaskId', () => {
    const oldTask = store.createTask(fullSpec({ title: 'v1' }), 'orchestrator')
    const newTask = store.createTask(fullSpec({ title: 'v2' }), 'orchestrator')
    const res = store.supersedeTask(oldTask.id, newTask.id, 'orchestrator')
    expect(res?.state).toBe('superseded')
    expect(res?.supersededBy).toBe(newTask.id)
    const ev = store.listEvents({ taskId: oldTask.id, limit: 1000 }).find((e) => e.data.to === 'superseded')
    expect(ev?.data.byTaskId).toBe(newTask.id)
  })

  it('a refused transition writes no pointer', () => {
    const oldTask = store.createTask(fullSpec({ title: 'v1' }), 'orchestrator')
    const newTask = store.createTask(fullSpec({ title: 'v2' }), 'orchestrator')
    store.transition(oldTask.id, ['tasked'], 'done', 'orchestrator')
    expect(store.supersedeTask(oldTask.id, newTask.id, 'orchestrator')).toBeNull()
    expect(store.getTask(oldTask.id)!.supersededBy).toBeNull()
  })
})

describe('checkpoints are invalidated when obsolete', () => {
  it('a successful delivery clears the execute checkpoint', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.saveCheckpoint(asg.claim.token, { phase: 'halfway' })).toBe(true)
    expectOk(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(store.getCheckpoint(task.id, 'execute')).toBeNull()
  })

  it('a planned transition clears the execute checkpoint', () => {
    const { task, asg } = planningClaim(store)
    expect(store.saveCheckpoint(asg.claim.token, { outline: ['a', 'b'] })).toBe(true)
    expectOk(store.completeStep(asg.claim.token, { status: 'delivered', plan: { children: [], role: 'implementer' } }))
    expect(store.getCheckpoint(task.id, 'execute')).toBeNull()
  })

  it('a passed verification clears the verify checkpoint', () => {
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    expect(store.saveCheckpoint(verify.claim.token, { checked: 1 })).toBe(true)
    expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: PASS_VERIFICATION,
      })
    )
    expect(store.getCheckpoint(task.id, 'verify')).toBeNull()
  })

  it('a failed attempt keeps its checkpoint for the retry', () => {
    const task = readyTask(store, { maxAttempts: 3 })
    const asg = claimExecute(store)
    store.saveCheckpoint(asg.claim.token, { phase: 'halfway' })
    expectOk(store.completeStep(asg.claim.token, { status: 'failed', notes: 'boom' }))
    expect(store.getCheckpoint(task.id, 'execute')).toEqual({ phase: 'halfway' })
  })

  it('reviseTask deletes every checkpoint: the revised task starts clean', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    store.saveCheckpoint(asg.claim.token, { phase: 'obsolete', spec: 'old' })

    store.reviseTask(task.id, { outcome: 'Completely new direction' }, 'rescope', 'human:mike')
    expect(store.getCheckpoint(task.id, 'execute')).toBeNull()

    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')
    const next = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w2', roles: ['implementer'] })
    expect(next?.task.id).toBe(task.id)
    expect(next!.checkpoint).toBeNull() // nothing from the dead revision leaks into the prompt
  })
})
