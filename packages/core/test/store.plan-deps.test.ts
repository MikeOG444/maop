import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, WorkerOutcomeSchema, type PlanOutput, type Task } from '../src/index.ts'
import { expectOk, fullSpec, ANY_VERSION } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

const child = (title: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title }), ...extra })

const planOutcome = (children: unknown[]) => ({
  status: 'delivered' as const,
  plan: { role: 'implementer', children } as unknown as PlanOutput,
})

function applyPlan(children: unknown[]): { parent: Task; byTitle: Map<string, Task> } {
  const parent = store.createTask(fullSpec({ title: 'Parent', role: undefined }), 'human:mike')
  store.transition(parent.id, ['tasked'], 'planning', 'test')
  const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId: 'agent:planner', roles: ['planner'] })!
  expectOk(store.completeStep(asg.claim.token, planOutcome(children)))
  const kids = store.listTasks({ parentId: parent.id })
  return { parent: store.getTask(parent.id)!, byTitle: new Map(kids.map((k) => [k.title, k])) }
}

describe('plan sibling dependencies (key / dependsOn)', () => {
  it('turns dependsOn keys into sibling task ids, whatever order the children are listed in', () => {
    const { parent, byTitle } = applyPlan([
      child('Combine', { dependsOn: ['a', 'b'] }),
      child('A', { key: 'a' }),
      child('B', { key: 'b' }),
    ])
    const [a, b, c] = ['A', 'B', 'Combine'].map((t) => byTitle.get(t)!)
    expect(c!.deps).toEqual([a!.id, b!.id])
    expect(a!.deps).toEqual([])
    expect(c!.revision).toBe(1) // created with its deps: no follow-up revision
    expect([...parent.deps].sort()).toEqual([a!.id, b!.id, c!.id].sort())
  })

  it('keeps pre-existing task deps alongside sibling deps', () => {
    const outside = store.createTask(fullSpec({ title: 'Outside' }), 'human:mike')
    const { byTitle } = applyPlan([child('A', { key: 'a' }), child('B', { dependsOn: ['a'], deps: [outside.id] })])
    expect(byTitle.get('B')!.deps).toEqual([outside.id, byTitle.get('A')!.id])
  })

  it.each([
    ['an unknown key', [child('A', { key: 'a', dependsOn: ['nope'] })], /unknown key "nope"/],
    ['a duplicate key', [child('A', { key: 'a' }), child('B', { key: 'a' })], /duplicate key "a"/],
    ['a self dependency', [child('A', { key: 'a', dependsOn: ['a'] })], /cycle/],
    [
      'a cycle',
      [child('A', { key: 'a', dependsOn: ['b'] }), child('B', { key: 'b', dependsOn: ['a'] })],
      /cycle/,
    ],
  ])('rejects a plan with %s', (_name, children, message) => {
    const parsed = WorkerOutcomeSchema.safeParse(planOutcome(children))
    expect(parsed.success).toBe(false)
    expect(parsed.error!.message.replaceAll('\\"', '"')).toMatch(message)
  })
})
