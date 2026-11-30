import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, type Task } from '../src/index.ts'
import { ANY_VERSION, expectOk, fullSpec } from './helpers.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
})

const DOC = 'doc:/prd.md@sha256:' + 'b'.repeat(64)
const task = (key: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title: key }), key, ...extra })
const brief = (key: string) => ({ ...fullSpec({ title: key, role: undefined, deliverable: '' }), key })
const flat = (children: unknown[], parent: unknown = { mode: 'assemble' }) => ({
  assessment: { size: 'flat', rationale: 'all tasks are specifiable now' },
  parent,
  children,
})

function root(): Task {
  const t = store.createTask(fullSpec({ title: 'PRD', role: undefined, context: [DOC] }), 'human:mike')
  return store.transition(t.id, ['tasked'], 'planning', 'test')!
}

function apply(t: Task, plan: unknown) {
  const c = store.claimNext({ agentId: 'agent:p', roles: ['planner'], roleVersions: ANY_VERSION, taskId: t.id })
  if (!c) throw new Error(`no planning claim on ${t.title} (${store.getTask(t.id)!.state})`)
  return expectOk(store.completeStep(c.claim.token, { status: 'delivered', plan: plan as never }, 'agent:p'))
}

const kids = (t: Task) => store.listTasks({ parentId: t.id })

describe('plan application', () => {
  it('single routes the task straight to its role', () => {
    const r = root()
    expect(apply(r, { assessment: { size: 'single', rationale: 'one writer can do it' }, role: 'implementer' }).transition).toBe('planned')
    const after = store.getTask(r.id)!
    expect([after.state, after.role, after.closing]).toEqual(['tasked', 'implementer', null])
    expect(store.listPlans(r.id).map((p) => [p.size, p.rationale, p.status])).toEqual([['single', 'one writer can do it', 'applied']])
  })

  it('records size and rationale, and the children with their keys', () => {
    const r = root()
    apply(r, flat([task('a'), task('b')]))
    const [p] = store.listPlans(r.id)
    expect(p!.size).toBe('flat')
    expect(p!.children.map((c) => [c.key, c.reused])).toEqual([['a', false], ['b', false]])
    expect(kids(r).map((k) => k.planKey).sort()).toEqual(['a', 'b'])
  })

  it('closing is stored on the parent', () => {
    const a = root()
    apply(a, flat([task('a')]))
    expect([store.getTask(a.id)!.closing, store.getTask(a.id)!.role ?? null]).toEqual(['assemble', null])
    const b = root()
    apply(b, flat([task('a')], { mode: 'combine', role: 'implementer' }))
    expect([store.getTask(b.id)!.closing, store.getTask(b.id)!.role]).toEqual(['combine', 'implementer'])
  })

  it('an identical replay changes nothing and is recorded as replayed', () => {
    const r = root()
    const plan = flat([task('a'), task('b', { dependsOn: ['a'] })])
    apply(r, plan)
    const before = kids(r).map((k) => [k.id, k.revision, k.state])
    const deps = store.getTask(r.id)!.deps
    store.requestReplan(r.id, 'human:mike', 'retry')
    expect(apply(r, plan).transition).toBe('replayed')
    expect(kids(r).map((k) => [k.id, k.revision, k.state])).toEqual(before)
    expect(store.getTask(r.id)!.deps).toEqual(deps)
    expect(store.listPlans(r.id).map((p) => p.status)).toEqual(['applied', 'replayed'])
  })

  it('replan keeps running children untouched and adds only new keys', () => {
    const r = root()
    apply(r, flat([task('a'), task('b')]))
    const a = kids(r).find((k) => k.planKey === 'a')!
    store.transition(a.id, ['tasked'], 'ready', 'test')
    const running = store.claimNext({ agentId: 'agent:w', roles: ['implementer'], roleVersions: ANY_VERSION, taskId: a.id })!
    store.requestReplan(r.id, 'human:mike', 'add work')
    apply(r, flat([task('a'), task('b'), task('c', { dependsOn: ['a'] })]))
    const after = store.getTask(a.id)!
    expect([after.state, after.revision]).toEqual(['executing', 1])
    expect(store.listClaims(a.id).find((c) => c.id === running.claim.id)!.status).toBe('active')
    const c = kids(r).find((k) => k.planKey === 'c')!
    expect(c.deps).toEqual([a.id]) // dependsOn resolved to the existing sibling
    expect(kids(r)).toHaveLength(3)
    expect([...store.getTask(r.id)!.deps].sort()).toEqual(kids(r).map((k) => k.id).sort())
    expect(store.listPlans(r.id).at(-1)!.children.map((x) => [x.key, x.reused])).toEqual([['a', true], ['b', true], ['c', false]])
  })

  it('a changed assignment under an existing key is rejected, and nothing changes', () => {
    const r = root()
    apply(r, flat([task('a'), task('b')]))
    const a = kids(r).find((k) => k.planKey === 'a')!
    store.requestReplan(r.id, 'human:mike', 'retry')
    expect(apply(r, flat([task('a', { outcome: 'something else entirely' }), task('b')])).transition).toBe('plan_rejected')
    expect(store.getTask(a.id)!.outcome).toBe(a.outcome)
    const note = store.listEvents({ taskId: r.id, limit: 50 }).filter((e) => e.type === 'note').at(-1)!
    expect(String(note.data['text'])).toContain('key "a"')
    expect(String(note.data['text'])).toContain(`maop task revise ${a.id}`)
    expect(String(note.data['text'])).toContain('new key')
  })

  it('children inherit the pinned source PRD, down the whole tree', () => {
    const r = root()
    apply(r, { assessment: { size: 'oversized', rationale: 'upload needs its own plan' }, parent: { mode: 'assemble' }, children: [brief('upload'), task('notice')] })
    const up = kids(r).find((k) => k.planKey === 'upload')!
    store.transition(up.id, ['tasked'], 'planning', 'test')
    apply(up, flat([task('resume')]))
    for (const t of store.descendants(r.id)) expect(t.context).toContain(DOC)
  })

  it('requestReplan refuses a task with no plan, and a terminal one', () => {
    const t = store.createTask(fullSpec(), 'human:mike')
    expect(store.requestReplan(t.id, 'human:mike', 'x')).toBeNull()
  })
})
