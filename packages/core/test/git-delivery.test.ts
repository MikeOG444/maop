// Record side of project code delivery: which parents are integrated rather
// than text-assembled, and the fencing that makes integration records safe to
// repeat across ticks and restarts.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, type Task } from '../src/index.ts'
import { ANY_VERSION, fullSpec } from './helpers.ts'

let dir: string
let store: Store
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-gitdel-')))
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function repoProject(): string {
  const repo = join(dir, 'r')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  store.projects.register({ id: 'app', name: 'app', path: repo, source: 'opened' }, 'human:mike')
  return repo
}

const claim = (t: Task, agentId: string) => store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })!.claim.token
const pass = (t: Task) => ({
  status: 'delivered' as const,
  verification: { verdict: 'pass' as const, criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass' as const, evidence: 'ok' })) },
})

/** A planned assemble parent in `project` whose two children delivered code and passed. */
function parentWithCodeChildren(project: string): Task {
  const root = store.createTask(fullSpec({ title: 'PRD', role: undefined, project }), 'human:mike')
  store.transition(root.id, ['tasked'], 'planning', 'test')
  const kid = (key: string) => ({ ...fullSpec({ title: key }), key })
  store.completeStep(claim(root, 'agent:p'), { status: 'delivered', plan: { assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'assemble' }, children: [kid('a'), kid('b')] } as never }, 'agent:p')
  for (const k of store.listTasks({ parentId: root.id })) {
    store.transition(k.id, ['tasked'], 'ready', 'test')
    store.completeStep(claim(k, 'agent:w'), { status: 'delivered', artifact: { kind: 'git', commit: 'a'.repeat(40), summary: k.title }, checks: [{ name: 't', status: 'pass' }] }, 'agent:w')
    store.completeStep(claim(k, 'agent:v'), pass(k), 'agent:v')
  }
  return store.getTask(root.id)!
}

describe('which parents are integrated', () => {
  it('code children outside a repository project are still text-assembled', () => {
    const root = parentWithCodeChildren('legacy')
    expect(store.git.integrationPlan(root.id)).toBeNull()
    expect(store.assembleParent(root.id)?.state).toBe('delivered')
    expect(store.latestDelivery(root.id)!.artifact.kind).toBe('text')
  })

  it('code children in a repository project wait for integration instead', () => {
    repoProject()
    const root = parentWithCodeChildren('app')
    expect(store.assembleParent(root.id)).toBeNull()
    const plan = store.git.integrationPlan(root.id)!
    expect(plan.parts.map((p) => p.kind)).toEqual(['git', 'git'])
    expect(store.git.integrationCandidates().map((p) => p.parent.id)).toEqual([root.id])
  })
})

describe('fenced integration records', () => {
  it('records once, for the current key only', () => {
    repoProject()
    const root = parentWithCodeChildren('app')
    store.git.pinBase(root.id, { branch: 'main', commit: 'b'.repeat(40) }, 'test')
    const plan = store.git.integrationPlan(root.id)!
    const result = { repo: '/r', branch: `maop/integrate/${root.id}`, commit: 'c'.repeat(40), base: plan.base!, merges: [] }
    expect(store.git.recordIntegration(root.id, 'stale-key', result)).toBeNull()
    expect(store.git.recordIntegration(root.id, plan.key, result)?.state).toBe('delivered')
    expect(store.git.recordIntegration(root.id, plan.key, result)).toBeNull() // a repeat records nothing
    expect(store.git.recordIntegrationConflict(root.id, plan.key, { children: [], files: [] })).toBeNull()
    const d = store.latestDelivery(root.id)!
    expect(d.artifact).toMatchObject({ kind: 'git', commit: 'c'.repeat(40), base: { branch: 'main' } })
    expect(d.artifact.links).toHaveLength(2)
    expect(store.listDeliveries(root.id)).toHaveLength(1)
  })

  it('an existing pin always wins over a later fallback', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    expect(store.git.pinBase(t.id, { branch: 'main', commit: '1'.repeat(40) }, 'x').commit).toBe('1'.repeat(40))
    expect(store.git.pinBase(t.id, { branch: 'dev', commit: '2'.repeat(40) }, 'x')).toEqual({ branch: 'main', commit: '1'.repeat(40) })
    expect(store.getTask(t.id)!.revision).toBe(1) // not a spec revision
  })

  it('owner actions run only with an approved decision matching the payload', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    const rec = store.git.requestOwnerAction({ rootId: t.id, kind: 'merge', keyBase: 'merge:k', payload: { a: 1 }, title: 't', description: 'd', by: 'human:mike' })
    expect(store.git.dispatchRefusal(rec.action)).toBeNull()
    store.db.prepare(`UPDATE external_actions SET payload = ? WHERE id = ?`).run(JSON.stringify({ a: 2 }), rec.action.id)
    expect(store.git.dispatchRefusal(store.getExternalActionByKey('merge:k')!)).toMatch(/no longer matches/)
    // pending → the same action; failed → a new attempt under a new key
    expect(store.git.requestOwnerAction({ rootId: t.id, kind: 'merge', keyBase: 'merge:k', payload: { a: 1 }, title: 't', description: 'd', by: 'human:mike' }).reused).toBe(true)
    expect(store.claimNextExternalAction()!.id).toBe(rec.action.id)
    store.resolveExternalAction(rec.action.id, 'failed', {})
    const retry = store.git.requestOwnerAction({ rootId: t.id, kind: 'merge', keyBase: 'merge:k', payload: { a: 1 }, title: 't', description: 'd', by: 'human:mike' })
    expect([retry.reused, retry.action.idempotencyKey]).toEqual([false, 'merge:k#2'])
  })
})
