import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, payloadHash, Store } from '../src/index.ts'
import { claimExecute, eventTypes, expectOk, readyTask, ANY_VERSION } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

/** Drive a task into awaiting_approval via a worker outcome and return it with its pending decision. */
function awaitApproval(payload: unknown = { to: 'client@example.com', subject: 'Release notes' }) {
  const task = readyTask(store)
  const asg = claimExecute(store)
  const res = expectOk(
    store.completeStep(asg.claim.token, {
      status: 'awaiting_approval',
      approval: {
        title: 'Send the release email',
        description: 'Sends release notes to the client list',
        kind: 'external_action',
        payload,
      },
    })
  )
  expect(res.transition).toBe('awaiting_approval')
  const pending = store.listDecisions({ status: 'pending', taskId: task.id })
  expect(pending).toHaveLength(1)
  return { task: store.getTask(task.id)!, decision: pending[0]! }
}

describe('awaiting_approval outcome', () => {
  it('creates a pending decision and pauses the task', () => {
    const { task, decision } = awaitApproval()
    expect(task.state).toBe('awaiting_approval')
    expect(decision.status).toBe('pending')
    expect(decision.kind).toBe('external_action')
    expect(decision.title).toBe('Send the release email')
    expect(decision.taskId).toBe(task.id)
    expect(decision.requestedBy).toBe('agent:w1')
    expect(decision.decidedBy).toBeNull()
    expect(decision.decidedAt).toBeNull()
    expect(eventTypes(store, task.id)).toContain(EVENT.DECISION_REQUESTED)
  })

  it('records the payload and its hash for material-change detection', () => {
    const payload = { to: 'client@example.com', amountUsd: 120 }
    const { decision } = awaitApproval(payload)
    expect(decision.payload).toEqual(payload)
    expect(decision.payloadHash).toBe(payloadHash(payload))
    expect(decision.payloadHash).not.toBe(payloadHash({ ...payload, amountUsd: 9000 }))
  })

  it('synthesizes a default approval request when the outcome carries none', () => {
    const task = readyTask(store, { title: 'Ship it' })
    const asg = claimExecute(store)
    expectOk(store.completeStep(asg.claim.token, { status: 'awaiting_approval', notes: 'needs a human' }))
    const pending = store.listDecisions({ status: 'pending', taskId: task.id })
    expect(pending).toHaveLength(1)
    expect(pending[0]!.title).toBe('Approval needed: Ship it')
    expect(pending[0]!.kind).toBe('decision')
    expect(pending[0]!.description).toBe('needs a human')
  })
})

describe('resolveDecision', () => {
  it('approved resumes the task to ready and records the decider', () => {
    const { task, decision } = awaitApproval()
    const resolved = store.resolveDecision(decision.id, 'approved', 'human:mike', 'go ahead')
    expect(resolved).not.toBeNull()
    expect(resolved!.status).toBe('approved')
    expect(resolved!.decidedBy).toBe('human:mike')
    expect(resolved!.decidedAt).not.toBeNull()
    expect(resolved!.note).toBe('go ahead')

    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(eventTypes(store, task.id)).toContain(EVENT.DECISION_RESOLVED)

    // the approval rides along on the next assignment
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w2', roles: ['implementer'] })
    expect(asg?.task.id).toBe(task.id)
    expect(asg?.approvals.map((d) => d.id)).toContain(decision.id)
  })

  it('denied blocks the task with the reason', () => {
    const { task, decision } = awaitApproval()
    const resolved = store.resolveDecision(decision.id, 'denied', 'human:mike', 'not this quarter')
    expect(resolved!.status).toBe('denied')
    const after = store.getTask(task.id)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('denied: not this quarter')
  })

  it('resolving twice returns null the second time and keeps the first decision', () => {
    const { task, decision } = awaitApproval()
    expect(store.resolveDecision(decision.id, 'approved', 'human:mike')).not.toBeNull()
    expect(store.resolveDecision(decision.id, 'denied', 'human:eve', 'changed my mind')).toBeNull()

    const final = store.getDecision(decision.id)!
    expect(final.status).toBe('approved')
    expect(final.decidedBy).toBe('human:mike')
    expect(store.getTask(task.id)!.state).toBe('ready') // the losing write changed nothing
  })

  it('resolving an unknown decision id returns null', () => {
    expect(store.resolveDecision('dec_missing', 'approved', 'human:mike')).toBeNull()
  })

  it('a decision without a task resolves without touching any task', () => {
    const decision = store.createDecision({
      title: 'Adopt the new role catalog layout',
      requestedBy: 'orchestrator',
    })
    expect(decision.taskId).toBeNull()
    const resolved = store.resolveDecision(decision.id, 'approved', 'human:mike')
    expect(resolved!.status).toBe('approved')
  })

  it('an approval that arrives after the task left awaiting_approval records the decision but does not re-route', () => {
    const { task, decision } = awaitApproval()
    store.cancelTask(task.id, 'human:mike', 'overtaken by events')
    const resolved = store.resolveDecision(decision.id, 'approved', 'human:mike')
    expect(resolved!.status).toBe('approved')
    expect(store.getTask(task.id)!.state).toBe('canceled')
  })
})

describe('listDecisions', () => {
  it('filters by status and taskId', () => {
    const a = awaitApproval()
    const b = awaitApproval()
    store.resolveDecision(a.decision.id, 'approved', 'human:mike')

    const pending = store.listDecisions({ status: 'pending' })
    expect(pending.map((d) => d.id)).toEqual([b.decision.id])

    const forA = store.listDecisions({ taskId: a.task.id })
    expect(forA).toHaveLength(1)
    expect(forA[0]!.status).toBe('approved')
  })

  it('clamps a negative limit instead of letting SQLite treat it as unlimited', () => {
    awaitApproval()
    awaitApproval()
    expect(store.listDecisions()).toHaveLength(2)
    expect(store.listDecisions({ limit: -1 })).toHaveLength(1) // clamped to 1, not unlimited
  })
})
