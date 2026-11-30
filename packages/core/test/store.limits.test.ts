import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type PlanningLimits, type Task } from '../src/index.ts'
import { ANY_VERSION, expectOk, fullSpec } from './helpers.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
})

const task = (key: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title: key }), key, ...extra })
const brief = (key: string) => ({ ...fullSpec({ title: key, role: undefined, deliverable: '' }), key })
const plan = (size: string, children: unknown[]) => ({ assessment: { size, rationale: size }, parent: { mode: 'assemble' }, children })

function planning(title = 'PRD'): Task {
  const t = store.createTask(fullSpec({ title, role: undefined }), 'human:mike')
  return store.transition(t.id, ['tasked'], 'planning', 'test')!
}
function apply(t: Task, p: unknown, planningLimits?: Partial<PlanningLimits>) {
  if (store.getTask(t.id)!.state === 'tasked') store.transition(t.id, ['tasked'], 'planning', 'test')
  const c = store.claimNext({ agentId: 'agent:p', roles: ['planner'], roleVersions: ANY_VERSION, taskId: t.id })!
  const limits = planningLimits ? { ...MaopConfigSchema.parse({}).planning, ...planningLimits } : undefined
  return expectOk(store.completeStep(c.claim.token, { status: 'delivered', plan: p as never }, 'agent:p', limits ? { planning: limits } : {}))
}
const kids = (t: Task) => store.listTasks({ parentId: t.id })

describe('planning limits', () => {
  it('defaults: 3 levels, 40 generated briefs and tasks per intake, 3 distinct rounds per revision', () => {
    expect(MaopConfigSchema.parse({}).planning).toEqual({ maxDepth: 3, maxTasksPerIntake: 40, maxPlanningRounds: 3 })
  })

  it('a brief at the depth limit cannot create briefs; its sibling is unaffected', () => {
    const root = planning()
    apply(root, plan('oversized', [brief('c'), task('d')]), { maxDepth: 2 })
    const c = kids(root).find((k) => k.planKey === 'c')!
    const d = kids(root).find((k) => k.planKey === 'd')!
    expect(apply(c, plan('oversized', [brief('deeper'), task('x')]), { maxDepth: 2 }).transition).toBe('plan_stopped')
    const blocked = store.getTask(c.id)!
    expect(blocked.state).toBe('blocked')
    expect(blocked.blockedReason).toMatch(/^Planning stopped: planning\.maxDepth \(2\)/)
    expect(blocked.blockedReason).toContain("'deeper'")
    expect(blocked.blockedReason).toContain(`maop task replan ${c.id}`)
    expect(kids(c)).toHaveLength(0)
    expect(store.getTask(d.id)!.state).toBe('tasked')
  })

  it('total work per intake is capped, counting the whole tree but not the root', () => {
    const root = planning()
    expect(apply(root, plan('flat', [task('a'), task('b'), task('c'), task('d')]), { maxTasksPerIntake: 3 }).transition).toBe('plan_stopped')
    expect(kids(root)).toHaveLength(0)
    expect(store.getTask(root.id)!.blockedReason).toMatch(/planning\.maxTasksPerIntake \(3\)/)
  })

  it('reused children do not consume the work budget', () => {
    const root = planning()
    apply(root, plan('flat', [task('a'), task('b'), task('c')]), { maxTasksPerIntake: 3 })
    store.requestReplan(root.id, 'human:mike', 'retry')
    // the same three under a changed plan (one more criterion on the parent's plan notes only): reused, nothing new
    const r = apply(root, { ...plan('flat', [task('a'), task('b'), task('c')]), notes: 'second look' }, { maxTasksPerIntake: 3 })
    expect(r.transition).toBe('replayed') // notes are not part of the assignment: identical
    expect(kids(root)).toHaveLength(3)
  })

  it('a distinct replan that adds nothing is stopped as no progress', () => {
    const root = planning()
    apply(root, plan('flat', [task('a'), task('b')]))
    store.requestReplan(root.id, 'human:mike', 'retry')
    expect(apply(root, plan('flat', [task('a')])).transition).toBe('plan_stopped')
    expect(store.getTask(root.id)!.blockedReason).toMatch(/^Planning stopped: the replan makes no progress/)
  })

  it('distinct planning rounds per task revision are capped at 3, and replays are free', () => {
    const root = planning()
    const p1 = plan('flat', [task('a')])
    apply(root, p1)
    for (const k of ['b', 'c']) {
      store.requestReplan(root.id, 'human:mike', 'more')
      apply(root, plan('flat', [task('a'), task(k)]))
    }
    store.requestReplan(root.id, 'human:mike', 'replay')
    expect(apply(root, plan('flat', [task('a'), task('c')])).transition).toBe('replayed') // identical to round 3: free
    store.requestReplan(root.id, 'human:mike', 'a fourth distinct round')
    expect(apply(root, plan('flat', [task('a'), task('d')])).transition).toBe('plan_stopped')
    expect(store.getTask(root.id)!.blockedReason).toMatch(/planning\.maxPlanningRounds \(3\)/)
    const plans = store.listPlans(root.id)
    expect(plans.map((p) => p.status)).toEqual(['applied', 'applied', 'applied', 'replayed', 'stopped'])
    expect(plans.at(-1)!.stopReason).toMatch(/maxPlanningRounds/)
  })

  it('a spec revision restarts the round count', () => {
    const root = planning()
    apply(root, plan('flat', [task('a')]))
    for (const k of ['b', 'c']) {
      store.requestReplan(root.id, 'human:mike', 'more')
      apply(root, plan('flat', [task('a'), task(k)]))
    }
    store.reviseTask(root.id, { priority: 1 }, 'reprioritize', 'human:mike')
    store.transition(root.id, ['tasked'], 'planning', 'test')
    expect(apply(root, plan('flat', [task('a'), task('d')])).transition).toBe('planned')
  })
})
