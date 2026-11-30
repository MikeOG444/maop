// Regressions from the independent review of Tasks 1–6: recovery paths that
// must actually recover, and limits that must not trap the owner.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, PlanOutputSchema, Store, type PlanningLimits, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { buildPrompt } from '@maop/harness'
import { checkOutcome } from '../../harness/src/plan-check.ts'
import { Orchestrator } from './orchestrator.ts'
import { ANY_VERSION, fullSpec } from '../../core/test/helpers.ts'

let dir: string
let store: Store
let orchestrator: Orchestrator
let catalog: ReturnType<typeof loadCatalog>
const OWNER = 'human:mike'
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-recovery-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  orchestrator = new Orchestrator({ config: { ...MaopConfigSchema.parse({}), root: dir }, store, catalog })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const kid = (key: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title: key }), key, ...extra })
const brief = (key: string) => ({ ...fullSpec({ title: key, role: undefined, deliverable: '' }), key, kind: 'brief' })
const plan = (children: unknown[], parent: unknown = { mode: 'assemble' }, size = 'flat') => ({ assessment: { size, rationale: 'r' }, parent, children })
const limits = (p: Partial<PlanningLimits>) => ({ planning: { ...MaopConfigSchema.parse({}).planning, ...p } })
const claim = (t: Task, agentId: string) => {
  const c = store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })
  if (!c) throw new Error(`no claim on ${t.title} (${store.getTask(t.id)!.state})`)
  return c.claim.token
}
function root(): Task {
  const r = store.createTask(fullSpec({ title: 'PRD', role: undefined }), OWNER)
  return store.transition(r.id, ['tasked'], 'planning', 'test')!
}
function apply(t: Task, p: unknown, opts = {}) {
  if (store.getTask(t.id)!.state !== 'planning') store.transition(t.id, ['tasked'], 'planning', 'test')
  const res = store.completeStep(claim(t, 'agent:p'), { status: 'delivered', plan: p as never }, 'agent:p', opts)
  if (!res.ok) throw new Error(res.reason)
  return res.transition
}
const results = (t: Task, failing: string[] = []) => ({
  status: 'delivered' as const,
  verification: {
    verdict: failing.length ? ('fail' as const) : ('pass' as const),
    criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: failing.includes(c.id) ? ('fail' as const) : ('pass' as const), evidence: 'e' })),
  },
})
function finishKids(r: Task) {
  orchestrator.tick()
  for (const k of store.listTasks({ parentId: r.id })) {
    if (k.state !== 'ready') continue
    store.completeStep(claim(k, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: k.title, content: `${k.title} body` } }, 'agent:w')
    store.completeStep(claim(k, 'agent:v'), results(k), 'agent:v')
  }
  orchestrator.tick()
}
const byKey = (r: Task, key: string) => store.listTasks({ parentId: r.id }).find((k) => k.planKey === key)!

describe('review fixes', () => {
  it('1. a dead child can be replaced under a new key, and the parent then closes', () => {
    const r = root()
    apply(r, plan([kid('a'), kid('b')]))
    store.cancelTask(byKey(r, 'b').id, OWNER, 'wrong approach')
    orchestrator.tick()
    expect(store.getTask(r.id)!.state).toBe('blocked')
    store.requestReplan(r.id, OWNER, 'replace b')
    expect(apply(r, plan([kid('b2')]))).toBe('planned')
    expect(store.getTask(r.id)!.deps).not.toContain(byKey(r, 'b').id)
    finishKids(r)
    expect(store.getTask(r.id)!.state).toBe('delivered') // assembled from a + b2
    expect(store.latestDelivery(r.id)!.artifact.links!.map((l) => l.title).sort()).toEqual(['a', 'b2'])
  })

  it('2. a stop does not use up a planning round: raising the limit unblocks', () => {
    const r = root()
    apply(r, plan([kid('a')]), limits({ maxPlanningRounds: 1 }))
    store.requestReplan(r.id, OWNER, 'more')
    expect(apply(r, plan([kid('a'), kid('b')]), limits({ maxPlanningRounds: 1 }))).toBe('plan_stopped')
    store.requestReplan(r.id, OWNER, 'limit raised')
    expect(apply(r, plan([kid('a'), kid('b')]), limits({ maxPlanningRounds: 2 }))).toBe('planned')
  })

  it('3. a brief may not name a role', () => {
    const p = PlanOutputSchema.safeParse(plan([{ ...brief('x'), role: 'implementer' }], { mode: 'assemble' }, 'oversized'))
    expect(p.success).toBe(false)
    expect(p.error!.message.replaceAll('\\"', '"')).toContain('"x": a brief has no role')
  })

  it('4a. the replanning prompt lists the existing children, and says omitting one keeps it', () => {
    const r = root()
    apply(r, plan([kid('a')]))
    store.requestReplan(r.id, OWNER, 'more')
    const asg = store.claimNext({ agentId: 'agent:p', roles: ['planner'], roleVersions: ANY_VERSION, taskId: r.id })!
    const prompt = buildPrompt(asg, catalog.getRole('planner')!, {
      existingChildren: store.listTasks({ parentId: r.id }).map((k) => ({ key: k.planKey!, title: k.title, state: k.state })),
    })
    expect(prompt).toContain('- "a": a (tasked)')
    expect(prompt).toMatch(/Omit an existing child to keep it unchanged/)
  })

  it('4b. after the owner revises a child explicitly, a plan carrying the revised assignment is accepted', () => {
    const r = root()
    apply(r, plan([kid('a')]))
    const a = byKey(r, 'a')
    store.reviseTask(a.id, { outcome: 'the revised outcome' }, 'owner revision', OWNER)
    store.requestReplan(r.id, OWNER, 'more')
    expect(apply(r, plan([kid('a', { outcome: 'the revised outcome' }), kid('b')]))).toBe('planned')
  })

  it('5. a combine parent names a child that can no longer finish', () => {
    const r = root()
    apply(r, plan([kid('a')], { mode: 'combine', role: 'implementer' }))
    store.cancelTask(byKey(r, 'a').id, OWNER, 'not needed')
    orchestrator.tick()
    expect(store.getTask(r.id)!.blockedReason).toMatch(/^Child 'a' is canceled and can no longer finish/)
  })

  it('6. a combine parent whose own criteria stay unmet stays open instead of failing', () => {
    const r = store.createTask(fullSpec({ title: 'PRD', role: undefined, maxAttempts: 1 }), OWNER)
    store.transition(r.id, ['tasked'], 'planning', 'test')
    apply(r, plan([kid('a')], { mode: 'combine', role: 'implementer' }))
    finishKids(r)
    store.completeStep(claim(store.getTask(r.id)!, 'agent:w2'), { status: 'delivered', artifact: { kind: 'text', summary: 'guide', content: 'g' } }, 'agent:w2')
    store.completeStep(claim(store.getTask(r.id)!, 'agent:v'), results(r, ['AC-2']), 'agent:v')
    const open = store.getTask(r.id)!
    expect(open.state).toBe('blocked')
    expect(open.blockedReason).toMatch(/^Parent criteria unmet: AC-2/)
    expect(store.requestReplan(r.id, OWNER, 'add the missing work')!.state).toBe('planning')
  })

  it('7. the planner contract requires an assessment for a plan with children', () => {
    const out = checkOutcome({ status: 'delivered', plan: { role: 'implementer', children: [kid('a')] } } as never, catalog, true)
    expect(out.status).toBe('failed')
    expect(out.notes).toMatch(/plan\.assessment is required/)
  })

  it('8. a task at the deepest level cannot be planned another level down', () => {
    const r = root()
    apply(r, plan([brief('b1')], { mode: 'assemble' }, 'oversized'), limits({ maxDepth: 2 }))
    const b1 = byKey(r, 'b1')
    apply(b1, plan([kid('leaf')]), limits({ maxDepth: 2 }))
    const leaf = byKey(b1, 'leaf')
    // a task at level 2 gets routed to planning (e.g. its role was removed)
    store.db.prepare(`UPDATE tasks SET state = 'planning' WHERE id = ?`).run(leaf.id)
    expect(apply(store.getTask(leaf.id)!, plan([kid('deeper')]), limits({ maxDepth: 2 }))).toBe('plan_stopped')
    expect(store.getTask(leaf.id)!.blockedReason).toMatch(/planning\.maxDepth \(2\)/)
  })

  it('10. only the owner may request a replan, and never past a pending decision', () => {
    const r = root()
    apply(r, plan([kid('a')]))
    expect(store.requestReplan(r.id, 'agent:somebody', 'x')).toBeNull()
    store.transition(r.id, ['tasked'], 'awaiting_approval', 'test')
    expect(store.requestReplan(r.id, OWNER, 'x')).toBeNull()
  })
})

describe('final review and live-run fixes', () => {
  it('an assembled delivery contains the verified children\'s content, so criteria about the result are checkable', () => {
    const r = root()
    apply(r, plan([kid('a'), kid('b')]))
    finishKids(r)
    const d = store.latestDelivery(r.id)!
    expect(d.artifact.kind).toBe('text')
    expect(d.artifact.content).toContain('## a')
    expect(d.artifact.content).toContain('a body')
    expect(d.artifact.content).toContain('b body')
    expect(d.artifact.links).toHaveLength(2)
  })

  it('R1. a replan gives a parent a fresh attempt budget', () => {
    const r = store.createTask(fullSpec({ title: 'PRD', role: undefined, maxAttempts: 2 }), OWNER)
    store.transition(r.id, ['tasked'], 'planning', 'test')
    apply(r, plan([kid('a')], { mode: 'combine', role: 'implementer' }))
    finishKids(r)
    for (let round = 0; round < 2; round++) {
      store.db.prepare(`UPDATE tasks SET run_after = NULL WHERE id = ?`).run(r.id)
      store.completeStep(claim(store.getTask(r.id)!, 'agent:w2'), { status: 'delivered', artifact: { kind: 'text', summary: 'g', content: 'g' } }, 'agent:w2')
      store.completeStep(claim(store.getTask(r.id)!, 'agent:v'), results(r, ['AC-2']), 'agent:v')
    }
    expect(store.getTask(r.id)!.state).toBe('blocked') // attempts used up: open, not failed
    const replanned = store.requestReplan(r.id, OWNER, 'add work')!
    expect([replanned.attempts, replanned.verifyAttempts]).toEqual([0, 0])
    // one malformed planner output no longer fails the whole PRD
    store.completeStep(claim(replanned, 'agent:p'), { status: 'failed', notes: 'bad output' }, 'agent:p')
    expect(store.getTask(r.id)!.state).not.toBe('failed')
  })

  it('R2. a brief planned as single or combine gets its deliverable from the plan', () => {
    const r = root()
    apply(r, plan([brief('up')], { mode: 'assemble' }, 'oversized'))
    const up = byKey(r, 'up')
    expect(apply(up, { assessment: { size: 'single', rationale: 'one writer' }, role: 'implementer' })).toBe('plan_rejected')
    store.db.prepare(`UPDATE tasks SET run_after = NULL WHERE id = ?`).run(up.id)
    expect(apply(store.getTask(up.id)!, { assessment: { size: 'single', rationale: 'one writer' }, role: 'implementer', deliverable: 'The upload spec as Markdown text' })).toBe('planned')
    orchestrator.tick()
    const after = store.getTask(up.id)!
    expect(after.deliverable).toBe('The upload spec as Markdown text')
    expect(after.state).toBe('ready') // not parked in intake
  })

  it('R3. a dead child that is no longer needed is dropped by a replan that omits it', () => {
    const r = root()
    apply(r, plan([kid('a'), kid('b')]))
    store.cancelTask(byKey(r, 'b').id, OWNER, 'not needed')
    orchestrator.tick()
    store.requestReplan(r.id, OWNER, 'drop b')
    expect(apply(r, plan([kid('a')]))).toBe('planned')
    expect(store.getTask(r.id)!.deps).toEqual([byKey(r, 'a').id])
  })

  it("R4. a planned child's owner is the parent's owner, whatever the planner wrote", () => {
    const r = root()
    apply(r, plan([kid('a', { owner: 'agent:planner' })]))
    expect(byKey(r, 'a').owner).toBe(OWNER)
  })

  it('R6. a refused replan names the owner who can do it', () => {
    const r = root()
    apply(r, plan([kid('a')]))
    expect(store.replanRefusal(r.id, 'human:eve')).toBe(`only the owner ${OWNER} can replan ${r.id}`)
    expect(store.replanRefusal(r.id, OWNER)).toBeNull()
  })

  it('R7. a closing parent names any dead dependency, not only its own children', () => {
    const r = root()
    const outside = store.createTask(fullSpec({ title: 'Prerequisite' }), OWNER)
    apply(r, plan([kid('a')]))
    store.db.prepare(`UPDATE tasks SET deps = ? WHERE id = ?`).run(JSON.stringify([...store.getTask(r.id)!.deps, outside.id]), r.id)
    store.cancelTask(outside.id, OWNER, 'dropped')
    orchestrator.tick()
    expect(store.getTask(r.id)!.blockedReason).toMatch(/^Dependency 'Prerequisite' is canceled/)
  })
})
