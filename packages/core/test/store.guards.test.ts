import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store } from '../src/index.ts'
import { claimExecute, driveToDelivered, expectOk, fullSpec, GIT_ARTIFACT, readyTask, ANY_VERSION, GIT_CHECKS } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

// -- pin guard (task-records.md §5.2, role-catalog.md §5) ---------------------

describe('claimNext pin guard', () => {
  it('claims a pinned role when the reported version matches the pin', () => {
    const task = readyTask(store)
    store.pinRole('implementer', 'sha256:pinned', 'human:mike')
    const asg = store.claimNext({
      agentId: 'agent:w1',
      roles: ['implementer'],
      roleVersions: { implementer: 'sha256:pinned' },
    })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
    expect(asg!.claim.roleVersion).toBe('sha256:pinned')
  })

  it('a mismatched reported version skips the pinned task (no claim, no attempt consumed)', () => {
    const task = readyTask(store)
    store.pinRole('implementer', 'sha256:pinned', 'human:mike')
    const asg = store.claimNext({
      agentId: 'agent:w1',
      roles: ['implementer'],
      roleVersions: { implementer: 'sha256:stale' },
    })
    expect(asg).toBeNull()
    const after = store.getTask(task.id)!
    expect(after.state).toBe('ready')
    expect(after.attempts).toBe(0)
  })

  it('a missing reported version skips the pinned task', () => {
    readyTask(store)
    store.pinRole('implementer', 'sha256:pinned', 'human:mike')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()
    expect(store.claimNext({ agentId: 'agent:w1', roles: ['implementer'], roleVersions: {} })).toBeNull()
  })

  it('skips the pinned candidate but claims a different unpinned task in the same call', () => {
    // the pinned task sorts first (higher priority) so the guard is what skips it
    const pinned = readyTask(store, { title: 'Pinned work', priority: 5 })
    const unpinned = readyTask(store, { title: 'Unpinned work', role: 'reviewer', priority: 1 })
    store.pinRole('implementer', 'sha256:pinned', 'human:mike')
    const asg = store.claimNext({
      agentId: 'agent:w1',
      roles: ['implementer', 'reviewer'],
      roleVersions: { implementer: 'sha256:stale', reviewer: 'sha256:any' },
    })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(unpinned.id)
    expect(store.getTask(pinned.id)!.state).toBe('ready')
  })

  it('a verify-step claim checks the pin for verifyRole, not the execute role', () => {
    driveToDelivered(store)
    store.pinRole('verifier', 'sha256:v-pin', 'human:mike')
    // wrong / missing verifier version: skipped
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v1', roles: ['verifier'] })).toBeNull()
    expect(
      store.claimNext({ agentId: 'agent:v1', roles: ['verifier'], roleVersions: { verifier: 'sha256:other' } })
    ).toBeNull()
    // matching version: claimable
    const asg = store.claimNext({
      agentId: 'agent:v1',
      roles: ['verifier'],
      roleVersions: { verifier: 'sha256:v-pin' },
    })
    expect(asg).not.toBeNull()
    expect(asg!.claim.step).toBe('verify')
    expect(asg!.claim.roleVersion).toBe('sha256:v-pin')
  })

  it("a planning-step claim checks the pin for 'planner'", () => {
    const parent = store.createTask(fullSpec({ title: 'Big feature', role: undefined }), 'orchestrator')
    expect(store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')?.state).toBe('planning')
    store.pinRole('planner', 'sha256:plan-pin', 'human:mike')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner-1', roles: ['planner'] })).toBeNull()
    expect(
      store.claimNext({ agentId: 'agent:planner-1', roles: ['planner'], roleVersions: { planner: 'sha256:nope' } })
    ).toBeNull()
    const asg = store.claimNext({
      agentId: 'agent:planner-1',
      roles: ['planner'],
      roleVersions: { planner: 'sha256:plan-pin' },
    })
    expect(asg).not.toBeNull()
    expect(asg!.claim.role).toBe('planner')
  })
})

// -- self-verify guard (authority.md §4.3) ------------------------------------

describe('claimNext self-verify guard', () => {
  it('the agent that delivered cannot claim the verify step', () => {
    const { task } = driveToDelivered(store) // delivered by agent:w1 (claim actor)
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['verifier', 'implementer'] })).toBeNull()
    expect(store.getTask(task.id)!.state).toBe('delivered')
  })

  it('a different agent can claim the verify step', () => {
    const { task } = driveToDelivered(store)
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v1', roles: ['verifier'] })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
    expect(asg!.claim.step).toBe('verify')
  })

  it('compares against the actual delivery actor passed to completeStep', () => {
    // mirror the worker: completeStep is called with the worker's agentId as
    // actor (packages/harness/src/worker.ts:completeStepWithRetry), so the
    // delivery's created_by is that agentId string.
    const task = readyTask(store)
    const asg = claimExecute(store, ['implementer'], 'agent:worker-9')
    expectOk(
      store.completeStep(
        asg.claim.token,
        { status: 'delivered', artifact: GIT_ARTIFACT, checks: GIT_CHECKS, evidence: 'done' },
        'agent:worker-9'
      )
    )
    expect(store.latestDelivery(task.id)!.createdBy).toBe('agent:worker-9')
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:worker-9', roles: ['verifier'] })).toBeNull()
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:worker-10', roles: ['verifier'] })).not.toBeNull()
  })

  it('allowSelfVerify grants the claim and the claim event records selfVerifyWaived', () => {
    const { task } = driveToDelivered(store)
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['verifier'], allowSelfVerify: true })
    expect(asg).not.toBeNull()
    expect(asg!.claim.step).toBe('verify')
    expect(asg!.claim.agentId).toBe('agent:w1')
    const claimEvents = store
      .listEvents({ taskId: task.id, limit: 1000 })
      .filter((e) => e.type === EVENT.CLAIM_CREATED && e.data.step === 'verify')
    expect(claimEvents).toHaveLength(1)
    expect(claimEvents[0]!.data.selfVerifyWaived).toBe(true)
  })

  it('an independent verify claim does not carry selfVerifyWaived, even under the flag', () => {
    const { task } = driveToDelivered(store)
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:v1', roles: ['verifier'], allowSelfVerify: true })
    expect(asg).not.toBeNull()
    const claimEvents = store
      .listEvents({ taskId: task.id, limit: 1000 })
      .filter((e) => e.type === EVENT.CLAIM_CREATED && e.data.step === 'verify')
    expect(claimEvents).toHaveLength(1)
    expect(claimEvents[0]!.data.selfVerifyWaived).toBeUndefined()
  })
})

// -- project-membership guard (authority.md §3.3) -----------------------------

describe('claimNext project-membership guard', () => {
  function register(agentId: string, projects?: string[]): void {
    store.upsertWorker({ id: agentId, name: agentId, roles: ['implementer'], runner: 'mock', projects })
  }

  it('a registered worker is refused a project outside its registration', () => {
    readyTask(store, { project: 'beta' })
    register('agent:w1', ['alpha'])
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], project: 'beta' })).toBeNull()
  })

  it('a registered worker claims within its own project', () => {
    const task = readyTask(store, { project: 'alpha' })
    register('agent:w1', ['alpha'])
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], project: 'alpha' })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
  })

  it('a request with no project defaults to the registered project, not all projects', () => {
    const alpha = readyTask(store, { project: 'alpha', title: 'Alpha work' })
    readyTask(store, { project: 'beta', title: 'Beta work' })
    register('agent:w1', ['alpha'])
    const first = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
    expect(first).not.toBeNull()
    expect(first!.task.id).toBe(alpha.id)
    // the only remaining ready task is in beta: out of scope, so no claim
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()
  })

  it('an unregistered agentId keeps the old unrestricted behavior', () => {
    const task = readyTask(store, { project: 'beta' })
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:untracked', roles: ['implementer'] })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
  })

  it('a worker registered without projects stays unrestricted (backward compatibility)', () => {
    const task = readyTask(store, { project: 'beta' })
    register('agent:w1') // no projects
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
  })

  it('a multi-project registration claims across exactly those projects', () => {
    readyTask(store, { project: 'alpha', title: 'Alpha work' })
    readyTask(store, { project: 'beta', title: 'Beta work' })
    readyTask(store, { project: 'gamma', title: 'Gamma work' })
    register('agent:w1', ['alpha', 'beta'])
    const got = new Set<string>()
    for (;;) {
      const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })
      if (!asg) break
      got.add(asg.task.project)
    }
    expect(got).toEqual(new Set(['alpha', 'beta']))
  })

  it('an explicitly targeted claim (taskId) escapes the no-project defaulting', () => {
    const beta = readyTask(store, { project: 'beta' })
    register('agent:w1', ['alpha'])
    // the claim-anything form survives only for explicit --task targeting
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], taskId: beta.id })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(beta.id)
  })

  it("a worker registered with projects [''] requesting project '' claims nothing", () => {
    readyTask(store, { project: 'alpha', title: 'Alpha work' })
    readyTask(store, { project: 'default', title: 'Default work' })
    register('agent:w1', [''])
    // explicit empty-string project: a real (unmatchable) filter, not all-projects scope
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], project: '' })).toBeNull()
    // no project at all: scoped to the registered [''] set, which matches nothing
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'] })).toBeNull()
    // other projects' tasks were not claimed
    expect(store.listTasks({ state: 'ready' })).toHaveLength(2)
  })

  it("an unregistered agent requesting project '' is filtered to project '', not unscoped", () => {
    readyTask(store, { project: 'alpha', title: 'Alpha work' })
    expect(store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:untracked', roles: ['implementer'], project: '' })).toBeNull()
    expect(store.listTasks({ state: 'ready' })).toHaveLength(1)
  })

  it('normal single-project flow is unchanged by the empty-string guard', () => {
    const task = readyTask(store, { project: 'alpha' })
    register('agent:w1', ['alpha'])
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:w1', roles: ['implementer'], project: 'alpha' })
    expect(asg).not.toBeNull()
    expect(asg!.task.id).toBe(task.id)
  })

  it('registered projects are persisted in workers.meta', () => {
    register('agent:w1', ['alpha', 'beta'])
    const worker = store.listWorkers().find((w) => w.id === 'agent:w1')!
    expect(worker.meta.projects).toEqual(['alpha', 'beta'])
  })
})

// -- config schema: project must be non-empty ---------------------------------

describe('MaopConfigSchema project', () => {
  it('rejects an empty project', () => {
    expect(() => MaopConfigSchema.parse({ project: '' })).toThrow()
  })

  it("defaults to 'default' and accepts a named project", () => {
    expect(MaopConfigSchema.parse({}).project).toBe('default')
    expect(MaopConfigSchema.parse({ project: 'alpha' }).project).toBe('alpha')
  })
})
