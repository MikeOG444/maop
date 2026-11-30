import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { chunk, EVENT, Store, type Task, type TaskSpecInput, type TaskState } from '../src/index.ts'
import { claimVerify, driveToDelivered, expectOk, fullSpec, PAST_ISO, FAIL_VERIFICATION } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

const CUTOFF = () => new Date().toISOString()

function age(taskId: string): void {
  store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(PAST_ISO, taskId)
}

/** Create a task, close it as done, and age it past any fresh cutoff. */
function agedDoneTask(overrides: Partial<TaskSpecInput> = {}): Task {
  const t = store.createTask(fullSpec(overrides), 'orchestrator')
  store.transition(t.id, ['tasked'], 'done', 'orchestrator')
  age(t.id)
  return store.getTask(t.id)!
}

function rowCount(table: string, col: string, taskId: string): number {
  return (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(taskId) as { n: number }).n
}

describe('purge', () => {
  it('dry-run reports identical counts to a real purge without deleting anything', () => {
    // a task with rows in every purged table
    const { task } = driveToDelivered(store)
    const verify = claimVerify(store)
    store.saveCheckpoint(verify.claim.token, { phase: 'checking' })
    expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: FAIL_VERIFICATION,
      })
    )
    const dec = store.createDecision({ taskId: task.id, title: 'ship it', requestedBy: 'human:mike' })
    store.resolveDecision(dec.id, 'approved', 'human:mike')
    store.enqueueExternalAction({ kind: 'email', payload: { to: 'mike' }, idempotencyKey: 'k1', taskId: task.id })
    // resolve the action: an unresolved (pending/in_flight/unknown) one rescues the task from purge
    const action = store.claimNextExternalAction()!
    store.resolveExternalAction(action.id, 'succeeded', { delivered: true })
    store.cancelTask(task.id, 'human:mike', 'cleanup')
    age(task.id)

    // a recent terminal task stays: updated_at is not before the cutoff
    const recent = store.createTask(fullSpec({ title: 'fresh' }), 'orchestrator')
    store.transition(recent.id, ['tasked'], 'done', 'orchestrator')
    store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() + 60_000).toISOString(), recent.id)

    const cutoff = CUTOFF()
    const dry = store.purge({ before: cutoff, dryRun: true })
    expect(dry.dryRun).toBe(true)
    expect(dry.cutoff).toBe(cutoff)
    expect(dry.taskIds).toEqual([task.id])
    expect(dry.skipped).toEqual([])
    for (const table of [
      'tasks',
      'task_revisions',
      'claims',
      'events',
      'deliveries',
      'verifications',
      'checkpoints',
      'runs',
      'decisions',
      'external_actions',
    ]) {
      expect(dry.counts[table], table).toBeGreaterThan(0)
    }
    // zero writes: everything is still there, and no purge event was appended
    expect(store.getTask(task.id)).toBeDefined()
    expect(store.listRuns({ taskId: task.id }).length).toBeGreaterThan(0)
    expect(store.listEvents({ limit: 1000 }).filter((e) => e.type === EVENT.PURGE)).toHaveLength(0)

    const real = store.purge({ before: cutoff }, 'human:mike')
    expect(real.dryRun).toBe(false)
    expect(real.taskIds).toEqual(dry.taskIds)
    expect(real.counts).toEqual(dry.counts)

    expect(store.getTask(task.id)).toBeUndefined()
    expect(store.getTask(recent.id)).toBeDefined()
    expect(store.listRuns({ taskId: task.id })).toHaveLength(0)
    expect(rowCount('task_revisions', 'task_id', task.id)).toBe(0)
    expect(rowCount('claims', 'task_id', task.id)).toBe(0)
    expect(rowCount('events', 'task_id', task.id)).toBe(0)
    expect(rowCount('deliveries', 'task_id', task.id)).toBe(0)
    expect(rowCount('verifications', 'task_id', task.id)).toBe(0)
    expect(rowCount('checkpoints', 'task_id', task.id)).toBe(0)
    expect(rowCount('decisions', 'task_id', task.id)).toBe(0)
    expect(rowCount('external_actions', 'task_id', task.id)).toBe(0)

    const purgeEvents = store.listEvents({ limit: 1000 }).filter((e) => e.type === EVENT.PURGE)
    expect(purgeEvents).toHaveLength(1)
    expect(purgeEvents[0]!.taskId).toBeNull()
    expect(purgeEvents[0]!.actor).toBe('human:mike')
    expect(purgeEvents[0]!.data.tasks).toBe(1)
    expect(purgeEvents[0]!.data.counts).toEqual(real.counts)
  })

  it('skips a done task that a live task depends on', () => {
    const dep = agedDoneTask({ title: 'dependency' })
    const live = store.createTask(fullSpec({ title: 'still running', deps: [dep.id] }), 'orchestrator')
    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toHaveLength(1)
    expect(res.skipped[0]!.id).toBe(dep.id)
    expect(res.skipped[0]!.reason).toContain(live.id)
    expect(store.getTask(dep.id)).toBeDefined()
  })

  it('skips a done parent with a live child', () => {
    const parent = agedDoneTask({ title: 'parent' })
    const child = store.createTask(fullSpec({ title: 'child', parentId: parent.id }), 'orchestrator')
    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toHaveLength(1)
    expect(res.skipped[0]!.id).toBe(parent.id)
    expect(res.skipped[0]!.reason).toContain(child.id)
  })

  it('transitively rescues a candidate that a skipped task depends on', () => {
    const dep = agedDoneTask({ title: 'old dependency' })
    const parent = store.createTask(fullSpec({ title: 'parent', deps: [dep.id] }), 'orchestrator')
    store.transition(parent.id, ['tasked'], 'done', 'orchestrator')
    age(parent.id)
    store.createTask(fullSpec({ title: 'live child', parentId: parent.id }), 'orchestrator')

    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped.map((s) => s.id).sort()).toEqual([dep.id, parent.id].sort())
    const depSkip = res.skipped.find((s) => s.id === dep.id)!
    expect(depSkip.reason).toContain(parent.id)
    expect(store.getTask(dep.id)).toBeDefined()
    expect(store.getTask(parent.id)).toBeDefined()
  })

  it('purges a done parent together with its purgeable children', () => {
    const parent = agedDoneTask({ title: 'parent' })
    const child = store.createTask(fullSpec({ title: 'child', parentId: parent.id }), 'orchestrator')
    store.transition(child.id, ['tasked'], 'done', 'orchestrator')
    age(child.id)
    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([parent.id, child.id].sort())
    expect(res.skipped).toEqual([])
  })

  it('skips a candidate with a pending decision', () => {
    const t = agedDoneTask({ title: 'pending approval' })
    store.createDecision({ taskId: t.id, title: 'needs a call', requestedBy: 'human:mike' })
    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toEqual([{ id: t.id, reason: 'pending decision' }])
  })

  it('skips a candidate that somehow still has an active claim', () => {
    const task = driveToDelivered(store).task
    const verify = claimVerify(store)
    // force the terminal state directly, leaving the verify claim active —
    // cancelTask would retire it, so simulate the "somehow" path raw
    store.db.prepare(`UPDATE tasks SET state = 'canceled' WHERE id = ?`).run(task.id)
    age(task.id)
    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toEqual([{ id: task.id, reason: 'active claim' }])
    expect(store.getTask(task.id)).toBeDefined()
    // release the claim and the task becomes purgeable
    store.releaseClaim(verify.claim.token, 'agent:v1', 'shutdown')
    age(task.id)
    expect(store.purge({ before: CUTOFF() }).taskIds).toEqual([task.id])
  })

  it('skips a candidate with a pending, in-flight, or unknown external action; resolved stays purgeable', () => {
    const t = agedDoneTask({ title: 'outbox holder' })
    store.enqueueExternalAction({ kind: 'email', payload: { to: 'mike' }, idempotencyKey: 'ok1', taskId: t.id })

    // pending
    let res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toEqual([{ id: t.id, reason: 'unresolved external action' }])

    // in_flight
    const action = store.claimNextExternalAction()!
    expect(action.status).toBe('in_flight')
    res = store.purge({ before: CUTOFF() })
    expect(res.skipped).toEqual([{ id: t.id, reason: 'unresolved external action' }])

    // unknown
    store.resolveExternalAction(action.id, 'unknown')
    res = store.purge({ before: CUTOFF() })
    expect(res.skipped).toEqual([{ id: t.id, reason: 'unresolved external action' }])

    // resolved: purgeable again
    store.resolveExternalAction(action.id, 'succeeded', { delivered: true })
    age(t.id)
    res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([t.id])
    expect(rowCount('external_actions', 'task_id', t.id)).toBe(0)
  })

  it('skips the superseded_by target of a surviving task', () => {
    const oldTask = store.createTask(fullSpec({ title: 'v1' }), 'orchestrator')
    const replacement = store.createTask(fullSpec({ title: 'v2' }), 'orchestrator')
    store.supersedeTask(oldTask.id, replacement.id, 'orchestrator')
    store.transition(replacement.id, ['tasked'], 'done', 'orchestrator')
    age(replacement.id) // replacement is an aged candidate
    // oldTask stays clearly after the cutoff, so it survives
    store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() + 60_000).toISOString(), oldTask.id)

    const res = store.purge({ before: CUTOFF() })
    expect(res.taskIds).toEqual([])
    expect(res.skipped).toEqual([
      { id: replacement.id, reason: `superseded_by target of surviving task ${oldTask.id}` },
    ])
    expect(store.getTask(replacement.id)).toBeDefined()

    // once the pointing task is purged too, both go together
    age(oldTask.id)
    const both = store.purge({ before: CUTOFF() })
    expect(both.taskIds).toEqual([oldTask.id, replacement.id].sort())
  })

  it('accepts failed when asked for explicitly and rejects non-terminal states', () => {
    const t = store.createTask(fullSpec({ title: 'doomed' }), 'orchestrator')
    store.transition(t.id, ['tasked'], 'failed', 'orchestrator')
    age(t.id)
    // failed is not in the default states
    expect(store.purge({ before: CUTOFF(), dryRun: true }).taskIds).toEqual([])
    expect(store.purge({ before: CUTOFF(), states: ['failed'] }).taskIds).toEqual([t.id])

    expect(() => store.purge({ before: CUTOFF(), states: ['ready' as TaskState] })).toThrow(/not terminal/)
    expect(() => store.purge({ before: CUTOFF(), states: ['executing' as TaskState] })).toThrow(/not terminal/)
  })
})

describe('chunk (keeps purge id lists under SQLite bound-variable caps)', () => {
  it('splits a list into batches of at most size, preserving order and every item', () => {
    const items = Array.from({ length: 1201 }, (_, i) => `t_${i}`)
    const batches = chunk(items, 500)
    expect(batches.map((b) => b.length)).toEqual([500, 500, 201])
    expect(batches.flat()).toEqual(items)
  })

  it('handles empty input, exact multiples, and lists smaller than one batch', () => {
    expect(chunk([], 500)).toEqual([])
    expect(chunk([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ])
    expect(chunk([1], 500)).toEqual([[1]])
  })

  it('rejects a non-positive or fractional size', () => {
    expect(() => chunk([1], 0)).toThrow(/positive integer/)
    expect(() => chunk([1], -5)).toThrow(/positive integer/)
    expect(() => chunk([1], 1.5)).toThrow(/positive integer/)
  })
})
