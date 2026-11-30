import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/index.ts'
import {
  claimExecute,
  claimVerify,
  clearRunAfter,
  driveToDelivered,
  expectOk,
  fullSpec,
  FUTURE_ISO,
  GIT_ARTIFACT,
  readyTask, FAIL_VERIFICATION, GIT_CHECKS
} from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

/** Create a complete role-less task and route it to planning. */
function planningTask(store: Store, overrides: Parameters<typeof fullSpec>[0] = {}) {
  const t = store.createTask(fullSpec({ role: undefined, ...overrides }), 'orchestrator')
  const moved = store.transition(t.id, ['tasked'], 'planning', 'orchestrator')
  if (!moved) throw new Error(`task ${t.id} did not reach planning (state=${t.state})`)
  return moved
}

describe('demandSummary', () => {
  it('does not count work whose handoff is incomplete: claimNext would never hand it out', () => {
    const t = store.createTask(fullSpec({ acceptanceCriteria: [] }), 'human:mike')
    store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(t.id) // legacy: queued anyway
    expect(store.demandSummary().executeClaimable).toBe(0)
    expect(store.demandSummary().items).toEqual([])
  })

  it('names the agents holding an active claim, once each, whatever the project filter', () => {
    readyTask(store, { project: 'elsewhere' })
    const asg = claimExecute(store, ['implementer'], 'agent:busy')
    expect(store.demandSummary('default').busyAgents).toEqual(['agent:busy'])
    store.releaseClaim(asg.claim.token, 'agent:busy', 'test')
    expect(store.demandSummary('default').busyAgents).toEqual([])
  })

  it('empty store: all zeros, no roles, no deliverers', () => {
    expect(store.demandSummary()).toEqual({
      executeClaimable: 0,
      verifyClaimable: 0,
      rolesNeeded: [],
      verifyDeliverers: {},
      busyAgents: [],
      items: [],
    })
  })

  it('counts a planning/ready/delivered mix with the right roles', () => {
    // delivered first: claimNext (inside driveToDelivered) takes the oldest
    // task of its role, so same-role ready tasks must come after
    const { task: delivered } = driveToDelivered(store, { title: 'Deliverable' })
    planningTask(store)
    readyTask(store, { role: 'implementer' })
    readyTask(store, { role: 'researcher' })

    const d = store.demandSummary()
    expect(d.executeClaimable).toBe(3) // planning + 2 ready
    expect(d.verifyClaimable).toBe(1)
    expect(d.rolesNeeded.sort()).toEqual(['implementer', 'planner', 'researcher', 'verifier'])
    expect(Object.keys(d.verifyDeliverers)).toEqual([delivered.id])
  })

  it('deps gate ready only: an unsatisfied-deps ready task is excluded while a planning task with the same deps counts', () => {
    const dep = store.createTask(fullSpec({ title: 'Dependency' }), 'orchestrator') // tasked: not a satisfied state
    readyTask(store, { deps: [dep.id] })
    planningTask(store, { deps: [dep.id] })

    const d = store.demandSummary()
    expect(d.executeClaimable).toBe(1)
    expect(d.rolesNeeded).toEqual(['planner'])
  })

  it('satisfied deps make the ready task claimable again', () => {
    const dep = readyTask(store, { title: 'Dependency' })
    store.transition(dep.id, ['ready'], 'done', 'orchestrator')
    readyTask(store, { deps: [dep.id] })
    // the dep itself went terminal, so only the dependent task counts
    expect(store.demandSummary().executeClaimable).toBe(1)
  })

  it('run_after in the future excludes a task from both counts', () => {
    const { task: delivered } = driveToDelivered(store, { title: 'Deliverable' })
    const ready = readyTask(store)
    store.db.prepare(`UPDATE tasks SET run_after = ? WHERE id IN (?, ?)`).run(FUTURE_ISO, ready.id, delivered.id)
    expect(store.demandSummary()).toEqual({
      executeClaimable: 0,
      verifyClaimable: 0,
      rolesNeeded: [],
      verifyDeliverers: {},
      busyAgents: [],
      items: [],
    })

    clearRunAfter(store, ready.id)
    clearRunAfter(store, delivered.id)
    const d = store.demandSummary()
    expect(d.executeClaimable).toBe(1)
    expect(d.verifyClaimable).toBe(1)
  })

  it('an active execute claim excludes the task even if its state reads ready', () => {
    const task = readyTask(store)
    claimExecute(store) // ready -> executing with an active claim
    // force the state back so only the claims-table check can exclude it
    store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(task.id)
    expect(store.demandSummary().executeClaimable).toBe(0)
  })

  it('an active verify claim excludes the task even if its state reads delivered', () => {
    const { task } = driveToDelivered(store)
    claimVerify(store) // delivered -> verifying with an active claim
    store.db.prepare(`UPDATE tasks SET state = 'delivered' WHERE id = ?`).run(task.id)
    const d = store.demandSummary()
    expect(d.verifyClaimable).toBe(0)
    expect(d.verifyDeliverers).toEqual({})
  })

  it('lists each claimable item with its deliverer and the pin the claim guards check', () => {
    const { task } = driveToDelivered(store, { title: 'Delivered' })
    const ready = readyTask(store, { role: 'researcher' })
    store.pinRole('researcher', 'v-approved', 'human:mike')
    const byTask = new Map(store.demandSummary().items.map((i) => [i.taskId, i]))
    expect(byTask.get(task.id)).toEqual({
      taskId: task.id, project: 'default', step: 'verify', role: 'verifier', deliveredBy: 'agent:w1', pinnedVersion: null,
    })
    expect(byTask.get(ready.id)).toEqual({
      taskId: ready.id, project: 'default', step: 'execute', role: 'researcher', deliveredBy: null, pinnedVersion: 'v-approved',
    })
  })

  it('verifyClaimable uses the task verifyRole and maps the deliverer', () => {
    const { task } = driveToDelivered(store, { verifyRole: 'qa' })
    const d = store.demandSummary()
    expect(d.verifyClaimable).toBe(1)
    expect(d.rolesNeeded).toEqual(['qa'])
    expect(d.verifyDeliverers[task.id]).toBe('agent:w1') // claimExecute's default agent
  })

  it('verifyDeliverers maps the LATEST delivery creator after rework', () => {
    const { task } = driveToDelivered(store, { maxAttempts: 3 })
    // verify fails -> rework -> a different agent delivers attempt 2
    const verify = claimVerify(store)
    expectOk(
      store.completeStep(verify.claim.token, {
        status: 'delivered',
        verification: FAIL_VERIFICATION,
      })
    )
    clearRunAfter(store, task.id)
    const asg = claimExecute(store, ['implementer'], 'agent:w2')
    expectOk(store.completeStep(asg.claim.token, { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS }))

    expect(store.demandSummary().verifyDeliverers[task.id]).toBe('agent:w2')
  })

  it('a ready task with no role counts for nothing (no worker role list can match it)', () => {
    const t = store.createTask(fullSpec({ role: undefined }), 'orchestrator')
    store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(t.id)
    expect(store.demandSummary().executeClaimable).toBe(0)
  })

  it('project filter scopes every field', () => {
    driveToDelivered(store, { project: 'alpha', title: 'Alpha deliverable' })
    readyTask(store, { project: 'alpha' })
    planningTask(store, { project: 'beta' })

    const alpha = store.demandSummary('alpha')
    expect(alpha.executeClaimable).toBe(1)
    expect(alpha.verifyClaimable).toBe(1)
    expect(alpha.rolesNeeded.sort()).toEqual(['implementer', 'verifier'])

    const beta = store.demandSummary('beta')
    expect(beta).toEqual({
      executeClaimable: 1,
      verifyClaimable: 0,
      rolesNeeded: ['planner'],
      verifyDeliverers: {},
      busyAgents: [],
      items: [expect.objectContaining({ project: 'beta', step: 'execute', role: 'planner', deliveredBy: null })],
    })

    // no filter sees everything
    const all = store.demandSummary()
    expect(all.executeClaimable).toBe(2)
    expect(all.verifyClaimable).toBe(1)
  })
})
