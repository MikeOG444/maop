import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, Store } from '../src/index.ts'
import {
  claimExecute,
  claimVerify,
  clearRunAfter,
  driveToDelivered,
  eventTypes,
  expectOk,
  fullSpec,
  GIT_ARTIFACT,
  readyTask,
  revisionRows,
} from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

const PASS_VERIFICATION = {
  verdict: 'pass' as const,
  criteria: [
    { criterion: 'code compiles', status: 'pass' as const, evidence: 'tsc --noEmit clean' },
    { criterion: 'tests pass', status: 'pass' as const, evidence: 'vitest 12 passed' },
  ],
  evidence: 'checked out abc1234 and ran the suite',
}

describe('createTask', () => {
  it('a complete spec lands in tasked', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    expect(t.state).toBe('tasked')
    expect(t.revision).toBe(1)
    expect(t.attempts).toBe(0)
    expect(t.runAfter).toBeNull()
  })

  it('missing outcome lands in intake', () => {
    const t = store.createTask(fullSpec({ outcome: '' }), 'human:mike')
    expect(t.state).toBe('intake')
  })

  it('missing owner lands in intake', () => {
    const t = store.createTask(fullSpec({ owner: '  ' }), 'human:mike')
    expect(t.state).toBe('intake')
  })

  it('snapshots revision 1 in task_revisions', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    const rows = revisionRows(store, t.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.revision).toBe(1)
    expect(rows[0]!.reason).toBe('created')
    const spec = JSON.parse(rows[0]!.spec) as { title: string; outcome: string }
    expect(spec.title).toBe(t.title)
    expect(spec.outcome).toBe(t.outcome)
  })

  it('appends a task.created event with the actor', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    const events = store.listEvents({ taskId: t.id })
    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe(EVENT.TASK_CREATED)
    expect(events[0]!.actor).toBe('human:mike')
    expect(events[0]!.data.state).toBe('tasked')
  })
})

describe('transition guard', () => {
  it('returns null and leaves state unchanged when the from-state does not match', () => {
    const t = store.createTask(fullSpec(), 'orchestrator') // tasked
    const before = eventTypes(store, t.id).length
    const res = store.transition(t.id, ['ready', 'blocked'], 'executing', 'orchestrator')
    expect(res).toBeNull()
    expect(store.getTask(t.id)!.state).toBe('tasked')
    expect(eventTypes(store, t.id).length).toBe(before) // no task.state event for a refused transition
  })

  it('moves the task and appends task.state when the guard matches', () => {
    const t = store.createTask(fullSpec(), 'orchestrator')
    const res = store.transition(t.id, ['tasked'], 'ready', 'orchestrator')
    expect(res?.state).toBe('ready')
    expect(eventTypes(store, t.id)).toContain(EVENT.TASK_STATE)
  })
})

describe('full happy path', () => {
  it('create -> ready -> execute -> delivered -> verify -> verified -> presented -> done', () => {
    const task = readyTask(store) // role implementer, verifyRole verifier, 2 criteria
    expect(task.state).toBe('ready')

    const exec = claimExecute(store)
    expect(exec.claim.step).toBe('execute')
    expect(exec.claim.attempt).toBe(1)
    expect(exec.task.state).toBe('executing')

    const delivered = expectOk(
      store.completeStep(exec.claim.token, {
        status: 'delivered',
        artifact: GIT_ARTIFACT,
        checks: [{ name: 'tsc', status: 'pass' }],
        evidence: 'typecheck clean on abc1234',
      })
    )
    expect(delivered.transition).toBe('delivered')
    expect(delivered.task.state).toBe('delivered')

    const deliveries = store.listDeliveries(task.id)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.artifact.kind).toBe('git')
    expect(deliveries[0]!.artifact.commit).toBe(GIT_ARTIFACT.commit)
    expect(deliveries[0]!.attempt).toBe(1)
    expect(deliveries[0]!.revision).toBe(1)
    expect(deliveries[0]!.checks).toEqual([{ name: 'tsc', status: 'pass' }])

    const verify = claimVerify(store)
    expect(verify.claim.step).toBe('verify')
    expect(verify.claim.role).toBe('verifier')
    expect(verify.claim.attempt).toBe(1) // verify does not consume an execute attempt
    expect(verify.task.state).toBe('verifying')

    const verified = expectOk(
      store.completeStep(verify.claim.token, { status: 'delivered', verification: PASS_VERIFICATION })
    )
    expect(verified.transition).toBe('verified')
    expect(verified.task.state).toBe('verified')

    const verifications = store.listVerifications(task.id)
    expect(verifications).toHaveLength(1)
    expect(verifications[0]!.verdict).toBe('pass')
    expect(verifications[0]!.criteria).toHaveLength(2)
    expect(verifications[0]!.deliveryId).toBe(deliveries[0]!.id)

    const done = store.recordPresentation(task.id, 'orchestrator', 'delivered to mike')
    expect(done?.state).toBe('done') // requiresAck=false auto-closes

    expect(eventTypes(store, task.id)).toEqual([
      EVENT.TASK_CREATED,
      EVENT.TASK_STATE, // ready
      EVENT.CLAIM_CREATED,
      EVENT.TASK_STATE, // executing
      EVENT.DELIVERY_RECORDED,
      EVENT.TASK_STATE, // delivered
      EVENT.RUN_RECORDED,
      EVENT.CLAIM_CREATED,
      EVENT.TASK_STATE, // verifying
      EVENT.VERIFICATION_RECORDED,
      EVENT.TASK_STATE, // verified
      EVENT.RUN_RECORDED,
      EVENT.TASK_STATE, // presented
      EVENT.PRESENTATION_RECORDED,
      EVENT.TASK_STATE, // done
    ])
  })

  it('requiresAck holds the task at presented until acknowledgeTask', () => {
    const { task } = driveToDelivered(store, { requiresAck: true })
    const verify = claimVerify(store)
    expectOk(store.completeStep(verify.claim.token, { status: 'delivered', verification: PASS_VERIFICATION }))

    const presented = store.recordPresentation(task.id, 'orchestrator')
    expect(presented?.state).toBe('presented')

    const acked = store.acknowledgeTask(task.id, 'human:mike')
    expect(acked?.state).toBe('done')
    const ackEvent = store.listEvents({ taskId: task.id, limit: 1000 }).find((e) => e.data.ackBy === 'human:mike')
    expect(ackEvent?.type).toBe(EVENT.TASK_STATE)
  })

  it('recordPresentation refuses a task that is not verified', () => {
    const t = readyTask(store)
    expect(store.recordPresentation(t.id, 'orchestrator')).toBeNull()
    expect(store.getTask(t.id)!.state).toBe('ready')
  })
})

describe('verification failure (rework)', () => {
  it('fail with attempts left sends the task back to ready with run_after, attempts preserved', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 3 })
    expect(store.getTask(task.id)!.attempts).toBe(1)

    const verify = claimVerify(store)
    const res = expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: {
          verdict: 'fail',
          criteria: [{ criterion: 'tests pass', status: 'fail', evidence: '2 failing' }],
        },
      })
    )
    expect(res.transition).toBe('rework')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.runAfter).not.toBeNull()
    expect(after.attempts).toBe(1) // preserved: rework does not reset or consume attempts
    expect(store.listVerifications(task.id)[0]!.verdict).toBe('fail')
  })

  it('fail on the final attempt moves the task to failed', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 1 })
    const verify = claimVerify(store)
    const res = expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: { verdict: 'fail', criteria: [] },
      })
    )
    expect(res.transition).toBe('failed')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('failed')
    expect(after.blockedReason).toBe('verification failed on final attempt')
  })

  it('a verify step reporting failed (inconclusive) returns the task to delivered', () => {
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    const res = expectOk(store.completeStep(verify.claim.token, { status: 'failed', notes: 'verifier crashed' }))
    expect(res.transition).toBe('verify_retry')
    expect(store.getTask(task.id)!.state).toBe('delivered')
  })
})

describe('failed execute outcome', () => {
  it('attempt below max requeues to ready with backoff', () => {
    const task = readyTask(store, { maxAttempts: 2 })
    const exec = claimExecute(store)
    const res = expectOk(store.completeStep(exec.claim.token, { status: 'failed', notes: 'build broke' }))
    expect(res.transition).toBe('retry')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.runAfter).not.toBeNull()
    expect(after.runAfter! > new Date().toISOString()).toBe(true)
    expect(after.attempts).toBe(1)
  })

  it('attempt equal to max fails the task with the reason recorded', () => {
    const task = readyTask(store, { maxAttempts: 2 })
    const first = claimExecute(store)
    expectOk(store.completeStep(first.claim.token, { status: 'failed', notes: 'first boom' }))
    clearRunAfter(store, task.id)

    const second = claimExecute(store)
    expect(second.claim.attempt).toBe(2)
    const res = expectOk(store.completeStep(second.claim.token, { status: 'failed', notes: 'second boom' }))
    expect(res.transition).toBe('failed')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('failed')
    expect(after.blockedReason).toBe('second boom')
    expect(after.attempts).toBe(2)
  })
})

describe('blocked outcome', () => {
  it('moves the task to blocked with blockedReason from blocker.reason', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    const res = expectOk(
      store.completeStep(exec.claim.token, {
        status: 'blocked',
        blocker: { reason: 'missing API credentials', needs: 'a scoped token', ownerHint: 'human:mike' },
      })
    )
    expect(res.transition).toBe('blocked')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('missing API credentials')
  })
})

describe('scope_mismatch outcome', () => {
  it('routes to planning without consuming the attempt', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    expect(exec.claim.attempt).toBe(1)
    const res = expectOk(
      store.completeStep(exec.claim.token, { status: 'scope_mismatch', notes: 'this is frontend work' })
    )
    expect(res.transition).toBe('scope_mismatch')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('planning')
    expect(after.attempts).toBe(0) // back to the pre-claim value
  })
})

describe('planner flow', () => {
  it('a planning task is claimable by the planner role and its plan creates children', () => {
    const parent = store.createTask(fullSpec({ title: 'Big feature', role: undefined }), 'orchestrator')
    expect(store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')?.state).toBe('planning')

    const asg = store.claimNext({ agentId: 'agent:planner-1', roles: ['planner'] })
    expect(asg).not.toBeNull()
    expect(asg!.claim.step).toBe('execute')
    expect(asg!.claim.role).toBe('planner')
    expect(asg!.task.id).toBe(parent.id)
    expect(asg!.task.state).toBe('executing')

    const res = expectOk(
      store.completeStep(asg!.claim.token, {
        status: 'delivered',
        plan: {
          children: [
            fullSpec({ title: 'Backend slice', role: 'implementer' }),
            fullSpec({ title: 'Frontend slice', role: 'frontender' }),
          ],
          role: 'implementer',
          notes: 'split by discipline',
        },
      })
    )
    expect(res.transition).toBe('planned')

    const after = store.getTask(parent.id)!
    expect(after.state).toBe('tasked')
    expect(after.role).toBe('implementer')

    const children = store.listTasks({ parentId: parent.id })
    expect(children).toHaveLength(2)
    for (const child of children) {
      expect(child.parentId).toBe(parent.id)
      expect(child.state).toBe('tasked')
    }
    expect(new Set(after.deps)).toEqual(new Set(children.map((c) => c.id)))
  })

  it('the replanned parent is not claimable until its children are satisfied', () => {
    const parent = store.createTask(fullSpec({ title: 'Big feature', role: undefined }), 'orchestrator')
    store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')
    const asg = store.claimNext({ agentId: 'agent:planner-1', roles: ['planner'] })!
    expectOk(
      store.completeStep(asg.claim.token, {
        status: 'delivered',
        plan: { children: [fullSpec({ title: 'Child', role: 'implementer' })], role: 'implementer' },
      })
    )
    store.transition(parent.id, ['tasked'], 'ready', 'orchestrator')
    // the child is only `tasked`, so the parent's deps are unsatisfied; the child itself is not ready either
    expect(store.claimNext({ agentId: 'agent:w1', roles: ['implementer'], taskId: parent.id })).toBeNull()
  })
})

describe('cancel / supersede', () => {
  it('cancelTask works from executing and records the reason', () => {
    const task = readyTask(store)
    claimExecute(store)
    const canceled = store.cancelTask(task.id, 'human:mike', 'no longer needed')
    expect(canceled?.state).toBe('canceled')
    expect(canceled?.blockedReason).toBe('no longer needed')
    const stateEvents = store.listEvents({ taskId: task.id, limit: 1000 }).filter((e) => e.data.to === 'canceled')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0]!.data.reason).toBe('no longer needed')
  })

  it('cancelTask refuses a terminal task', () => {
    const task = readyTask(store)
    store.cancelTask(task.id, 'human:mike', 'first')
    expect(store.cancelTask(task.id, 'human:mike', 'again')).toBeNull()
  })

  it('supersedeTask records superseded_by', () => {
    const oldTask = store.createTask(fullSpec({ title: 'v1' }), 'orchestrator')
    const newTask = store.createTask(fullSpec({ title: 'v2' }), 'orchestrator')
    const res = store.supersedeTask(oldTask.id, newTask.id, 'orchestrator')
    expect(res?.state).toBe('superseded')
    expect(res?.supersededBy).toBe(newTask.id)
  })
})

describe('reviseTask', () => {
  it('bumps the revision, snapshots the spec, and re-routes a blocked task to tasked', () => {
    const task = readyTask(store)
    const exec = claimExecute(store)
    expectOk(store.completeStep(exec.claim.token, { status: 'blocked', blocker: { reason: 'spec unclear' } }))
    expect(store.getTask(task.id)!.state).toBe('blocked')

    const revised = store.reviseTask(task.id, { outcome: 'Clarified: widget renders offline too' }, 'clarified scope', 'human:mike')
    expect(revised).not.toBeNull()
    expect(revised!.revision).toBe(2)
    expect(revised!.state).toBe('tasked')
    expect(revised!.blockedReason).toBeNull()
    expect(revised!.runAfter).toBeNull()
    expect(revised!.outcome).toBe('Clarified: widget renders offline too')

    const rows = revisionRows(store, task.id)
    expect(rows.map((r) => r.revision)).toEqual([1, 2])
    expect(rows[1]!.reason).toBe('clarified scope')
    expect(eventTypes(store, task.id)).toContain(EVENT.TASK_REVISED)
  })

  it('returns null for a done task', () => {
    const task = store.createTask(fullSpec(), 'orchestrator')
    store.transition(task.id, ['tasked'], 'done', 'orchestrator')
    expect(store.reviseTask(task.id, { title: 'too late' }, 'nope', 'human:mike')).toBeNull()
    expect(store.getTask(task.id)!.revision).toBe(1)
  })
})

describe('events', () => {
  it('listEvents with afterSeq returns only newer events in ascending order', () => {
    const t1 = store.createTask(fullSpec({ title: 'first' }), 'orchestrator')
    const all = store.listEvents({ limit: 1000 })
    const cutoff = all[all.length - 1]!.seq
    const t2 = store.createTask(fullSpec({ title: 'second' }), 'orchestrator')
    store.transition(t2.id, ['tasked'], 'ready', 'orchestrator')

    const newer = store.listEvents({ afterSeq: cutoff, limit: 1000 })
    expect(newer.length).toBeGreaterThanOrEqual(2)
    expect(newer.every((e) => e.seq > cutoff)).toBe(true)
    expect(newer.map((e) => e.seq)).toEqual([...newer.map((e) => e.seq)].sort((a, b) => a - b))
    expect(newer.some((e) => e.taskId === t1.id)).toBe(false)
  })

  it('listEvents taskId filter returns only that task’s events', () => {
    const t1 = store.createTask(fullSpec({ title: 'mine' }), 'orchestrator')
    store.createTask(fullSpec({ title: 'other' }), 'orchestrator')
    const events = store.listEvents({ taskId: t1.id, limit: 1000 })
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.taskId === t1.id)).toBe(true)
  })
})
