import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, Store } from '../src/index.ts'
import {
  claimExecute,
  claimRow,
  claimVerify,
  driveToDelivered,
  expectErr,
  expectOk,
  forceExpireClaim,
  fullSpec,
  FUTURE_ISO,
  GIT_ARTIFACT,
  readyTask, ANY_VERSION, GIT_CHECKS } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

describe('claimNext', () => {
  it('claims a ready task with a matching role: executing, attempt 1, task + null checkpoint', () => {
    const task = readyTask(store)
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
    expect(asg!.task.state).toBe('executing')
    expect(asg!.task.attempts).toBe(1)
    expect(asg!.claim.step).toBe('execute')
    expect(asg!.claim.attempt).toBe(1)
    expect(asg!.claim.status).toBe('active')
    expect(asg!.claim.agentId).toBe('agent:w1')
    expect(asg!.claim.role).toBe('implementer')
    expect(asg!.claim.token).toMatch(/^[0-9a-f]{32}$/)
    expect(asg!.checkpoint).toBeNull()
    expect(asg!.approvals).toEqual([])
  })

  it('records the role version from the claim request', () => {
    readyTask(store)
    const asg = store.claimNext({
      agentId: 'agent:w1',
      roles: ['implementer'],
      roleVersions: { implementer: 'sha256:cafe' },
    })
    expect(asg!.claim.roleVersion).toBe('sha256:cafe')
  })

  it('a second claimNext for the same task returns null (single active claim)', () => {
    const task = readyTask(store)
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).not.toBeNull()
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w2', roles: ['implementer'] })).toBeNull()
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w2', roles: ['implementer'], taskId: task.id })).toBeNull()
    expect(store.getTask(task.id)!.attempts).toBe(1) // the refused claim consumed nothing
  })

  it('a worker with a non-matching role gets null and the task stays ready', () => {
    const task = readyTask(store) // role implementer
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['tester', 'frontender'] })).toBeNull()
    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.attempts).toBe(0)
  })

  it('an empty role list gets null', () => {
    readyTask(store)
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: [] })).toBeNull()
  })

  it('a ready task with an unsatisfied dep is not claimable; satisfying the dep unlocks it', () => {
    const dep = store.createTask(fullSpec({ title: 'dependency' }), 'orchestrator') // tasked: not satisfied
    const task = store.createTask(fullSpec({ title: 'dependent', deps: [dep.id] }), 'orchestrator')
    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')

    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], taskId: task.id })).toBeNull()
    expect(store.getTask(task.id)!.state).toBe('ready')

    store.transition(dep.id, ['tasked'], 'done', 'orchestrator')
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], taskId: task.id })
    expect(asg?.task.id).toBe(task.id)
  })

  it('a dep on a missing task id blocks claiming', () => {
    const task = store.createTask(fullSpec({ deps: ['t_doesnotexist'] }), 'orchestrator')
    store.transition(task.id, ['tasked'], 'ready', 'orchestrator')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()
  })

  it('run_after in the future blocks claiming', () => {
    const t = store.createTask(fullSpec(), 'orchestrator')
    store.transition(t.id, ['tasked'], 'ready', 'orchestrator', { runAfter: FUTURE_ISO })
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()

    store.db.prepare(`UPDATE tasks SET run_after = NULL WHERE id = ?`).run(t.id)
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })?.task.id).toBe(t.id)
  })

  it('higher priority tasks are claimed first', () => {
    readyTask(store, { title: 'low', priority: 0 })
    const high = readyTask(store, { title: 'high', priority: 5 })
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })!.task.id).toBe(high.id)
  })
})

describe('fencing', () => {
  it('completeStep with a random token is rejected as stale_token', () => {
    readyTask(store)
    claimExecute(store)
    const res = expectErr(store.completeStep('f'.repeat(32), { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(res.reason).toBe('stale_token')
  })

  it('completeStep on an expired lease is fenced; the task is requeued immediately', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.saveCheckpoint(asg.claim.token, { phase: 'halfway', filesDone: 3 })).toBe(true)

    forceExpireClaim(store, asg.claim.id)

    const res = expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(res.reason).toBe('lease_expired')
    // the fencing path expires + requeues in one step so the task can never be orphaned
    expect(store.getTask(task.id)!.state).toBe('ready')
    expect(claimRow(store, asg.claim.id).status).toBe('expired')
    expect(store.listDeliveries(task.id)).toHaveLength(0) // the late write recorded nothing
  })

  it('after a fenced completeStep, the task is ready with the checkpoint preserved (reap is a no-op)', () => {
    const task = readyTask(store, { maxAttempts: 3 })
    const asg = claimExecute(store)
    store.saveCheckpoint(asg.claim.token, { phase: 'halfway' })
    forceExpireClaim(store, asg.claim.id)
    expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))

    store.reapExpiredClaims()

    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready') // attempt 1 < maxAttempts 3
    expect(after.runAfter).not.toBeNull()
    expect(claimRow(store, asg.claim.id).status).toBe('expired')
    expect(store.getCheckpoint(task.id, 'execute')).toEqual({ phase: 'halfway' })
  })

  it('reapExpiredClaims expires a stale active claim and requeues with backoff and checkpoint', () => {
    const task = readyTask(store, { maxAttempts: 3 })
    const asg = claimExecute(store)
    store.saveCheckpoint(asg.claim.token, { phase: 'halfway' })
    forceExpireClaim(store, asg.claim.id)

    const reaped = store.reapExpiredClaims()
    expect(reaped).toBe(1)

    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.runAfter).not.toBeNull()
    expect(after.attempts).toBe(1)
    expect(claimRow(store, asg.claim.id).status).toBe('expired')
    expect(store.getCheckpoint(task.id, 'execute')).toEqual({ phase: 'halfway' })
    const types = store.listEvents({ taskId: task.id, limit: 1000 }).map((e) => e.type)
    expect(types).toContain(EVENT.CLAIM_EXPIRED)

    // the next worker resumes from the checkpoint
    store.db.prepare(`UPDATE tasks SET run_after = NULL WHERE id = ?`).run(task.id)
    const next = claimExecute(store, ['implementer'], 'agent:w2')
    expect(next.claim.attempt).toBe(2)
    expect(next.checkpoint).toEqual({ phase: 'halfway' })
  })

  it('reapExpiredClaims on the final attempt fails the task', () => {
    const task = readyTask(store, { maxAttempts: 1 })
    const asg = claimExecute(store)
    forceExpireClaim(store, asg.claim.id)

    expect(store.reapExpiredClaims()).toBe(1)
    const after = store.getTask(task.id)!
    expect(after.state).toBe('failed')
    expect(after.blockedReason).toMatch(/lease expired/)
  })

  it('an expired verify claim returns the task to delivered', () => {
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    forceExpireClaim(store, verify.claim.id)
    expect(store.reapExpiredClaims()).toBe(1)
    expect(store.getTask(task.id)!.state).toBe('delivered')
  })

  it('heartbeatClaim extends an active lease and refuses an expired one', () => {
    readyTask(store)
    const asg = claimExecute(store)
    expect(store.heartbeatClaim(asg.claim.token)).toBe(true)
    expect(claimRow(store, asg.claim.id).expires_at > new Date().toISOString()).toBe(true)

    forceExpireClaim(store, asg.claim.id)
    expect(store.heartbeatClaim(asg.claim.token)).toBe(false)
  })

  it('saveCheckpoint refuses a stale token and an expired lease', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.saveCheckpoint('f'.repeat(32), { nope: true })).toBe(false)

    forceExpireClaim(store, asg.claim.id)
    expect(store.saveCheckpoint(asg.claim.token, { late: true })).toBe(false)
    expect(store.getCheckpoint(task.id, 'execute')).toBeNull()
  })

  it('completeStep is single-shot: a second write with the same token is stale', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expectOk(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    const res = expectErr(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT }))
    expect(res.reason).toBe('stale_token')
    expect(store.listDeliveries(task.id)).toHaveLength(1)
  })

  it('completeStep rejects a malformed outcome without touching the claim', () => {
    readyTask(store)
    const asg = claimExecute(store)
    const res = expectErr(
      store.completeStep(asg.claim.token, { status: 'nonsense' } as never)
    )
    expect(res.reason).toBe('invalid_outcome')
    expect(claimRow(store, asg.claim.id).status).toBe('active')
  })
})

describe('releaseClaim', () => {
  it('releasing an execute claim returns the task to ready and refunds the attempt', () => {
    const task = readyTask(store)
    const asg = claimExecute(store)
    expect(store.getTask(task.id)!.attempts).toBe(1)

    expect(store.releaseClaim(asg.claim.token, 'agent:w1', 'missing capability')).toBe(true)
    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.attempts).toBe(0) // released attempts do not count
    expect(claimRow(store, asg.claim.id).status).toBe('released')
    const released = store.listEvents({ taskId: task.id, limit: 1000 }).find((e) => e.type === EVENT.CLAIM_RELEASED)
    expect(released?.data.reason).toBe('missing capability')
  })

  it('releasing a verify claim returns the task to delivered', () => {
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    expect(store.releaseClaim(verify.claim.token, 'agent:v1', 'shutdown')).toBe(true)
    const after = store.getTask(task.id)!
    expect(after.state).toBe('delivered')
    expect(after.attempts).toBe(1) // verify release does not touch execute attempts
  })

  it('releasing an unknown or already-completed token returns false', () => {
    readyTask(store)
    const asg = claimExecute(store)
    expect(store.releaseClaim('f'.repeat(32), 'agent:w1', 'nope')).toBe(false)
    expectOk(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))
    expect(store.releaseClaim(asg.claim.token, 'agent:w1', 'too late')).toBe(false)
  })
})
