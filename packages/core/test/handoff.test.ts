// Regressions for the handoff contract: incomplete work is held before claim,
// verification is checked against the exact delivery and the recorded
// criteria, and legacy work is recovered without losing progress.
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assessHandoff, HandoffAuthorityError, Store, type Task } from '../src/index.ts'
import { ANY_VERSION, expectOk, fullSpec } from './helpers.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
})

const OWNER = 'human:mike'
const claim = (task: Task, agentId: string, roles = ['planner', 'implementer', 'verifier']) =>
  store.claimNext({ agentId, roles, roleVersions: ANY_VERSION, taskId: task.id })

function ready(overrides = {}) {
  const t = store.createTask(fullSpec(overrides), OWNER)
  return store.transition(t.id, ['tasked'], 'ready', 'test')!
}

function deliver(task: Task, artifact: Record<string, unknown> = { kind: 'text', summary: 'S', content: 'the text' }, checks: unknown[] = []) {
  const c = claim(task, 'agent:w')!
  return store.completeStep(c.claim.token, { status: 'delivered', artifact: artifact as never, checks: checks as never }, 'agent:w')
}

const pass = (results: Record<string, unknown>[]) => ({
  status: 'delivered' as const,
  verification: { verdict: 'pass' as const, criteria: results as never },
})

describe('direct work: one readiness contract, held before claim', () => {
  it.each([
    ['acceptanceCriteria', { acceptanceCriteria: [] }],
    ['scope', { scope: {} }],
    ['deliverable', { deliverable: '' }],
    ['context', { context: ['doc:/tmp/prd.md'] }],
    ['deps', { deps: ['t_missing'] }],
  ])('a task missing %s parks in intake with the gap, who resolves it and the next action', (field, overrides) => {
    const t = store.createTask(fullSpec(overrides), OWNER)
    expect(t.state).toBe('intake')
    const gaps = assessHandoff(t, 'execute', { depExists: (id) => store.getTask(id) !== undefined })
    const gap = gaps.find((g) => g.field === field)!
    expect(gap.resolver).toBe(OWNER)
    expect(gap.nextAction).toMatch(/maop task revise/)
  })

  it('a planning brief is ready without a role or deliverable', () => {
    const t = store.createTask(fullSpec({ role: undefined, deliverable: '' }), OWNER)
    expect(t.state).toBe('tasked')
  })

  it('criteria get stable ids that survive a revision', () => {
    const t = store.createTask(fullSpec({ acceptanceCriteria: ['first', 'second'] }), OWNER)
    expect(t.acceptanceCriteria.map((c) => c.id)).toEqual(['AC-1', 'AC-2'])
    const r = store.reviseTask(t.id, { acceptanceCriteria: ['second', 'third'] }, 'edit', OWNER)!
    expect(r.acceptanceCriteria).toEqual([
      { id: 'AC-2', text: 'second', source: null },
      { id: 'AC-3', text: 'third', source: null },
    ])
  })

  it('claimNext refuses incomplete work even when it is queued in ready', () => {
    const t = store.createTask(fullSpec({ acceptanceCriteria: [] }), OWNER)
    store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(t.id)
    expect(claim(t, 'agent:w')).toBeNull()
  })

  it('a claim must report the role version, and records it', () => {
    const t = ready()
    expect(store.claimNext({ agentId: 'agent:w', roles: ['implementer'] })).toBeNull()
    const c = store.claimNext({ agentId: 'agent:w', roles: ['implementer'], roleVersions: { implementer: 'v7' } })!
    expect(c.claim.roleVersion).toBe('v7')
    expect(c.task.id).toBe(t.id)
  })

  it('only the owner may make a material change', () => {
    const t = store.createTask(fullSpec(), OWNER)
    expect(() => store.reviseTask(t.id, { outcome: 'something else' }, 'r', 'agent:planner')).toThrow(HandoffAuthorityError)
    expect(() => store.reviseTask(t.id, { acceptanceCriteria: ['x'] }, 'r', 'human:other')).toThrow(HandoffAuthorityError)
    expect(() => store.reviseTask(t.id, { owner: 'human:other' }, 'r', 'human:other')).toThrow(HandoffAuthorityError)
    expect(store.reviseTask(t.id, { priority: 5 }, 'r', 'agent:planner')!.priority).toBe(5)
    expect(store.reviseTask(t.id, { outcome: 'new outcome' }, 'r', OWNER)!.outcome).toBe('new outcome')
  })
})

describe('planned work', () => {
  function planWith(children: unknown[]) {
    const root = store.createTask(
      fullSpec({ role: undefined, acceptanceCriteria: [{ id: 'PRD-1', text: 'Docs ship' }, { id: 'PRD-2', text: 'Links resolve' }] }),
      OWNER
    )
    store.transition(root.id, ['tasked'], 'planning', 'test')
    const c = claim(root, 'agent:p')!
    const res = store.completeStep(c.claim.token, { status: 'delivered', plan: { role: 'implementer', children: children as never } }, 'agent:p')
    return { root, res }
  }

  it('rejects a plan whose child handoff is incomplete, creating nothing', () => {
    // the plan schema catches missing criteria; a missing scope is the store's handoff check
    const { root, res } = planWith([fullSpec({ title: 'Good' }), fullSpec({ title: 'No scope', scope: {} })])
    expect(expectOk(res).transition).toBe('plan_rejected')
    expect(store.listTasks({ parentId: root.id })).toHaveLength(0)
    expect(store.getTask(root.id)!.state).toBe('planning')
    const run = store.listRuns({ taskId: root.id })[0]!
    expect(run.transition).toBe('plan_rejected')
    const note = store.listEvents({ taskId: root.id, limit: 50 }).find((e) => e.type === 'note')!
    expect(String(note.data['text'])).toContain("'No scope'")
    expect(String(note.data['text'])).toContain('scope')
  })

  it("resolves a child's reference to a PRD criterion and persists the text on its revision", () => {
    const { root } = planWith([fullSpec({ title: 'Links', acceptanceCriteria: [{ ref: 'PRD-2' }, 'own check'] })])
    const kid = store.listTasks({ parentId: root.id })[0]!
    expect(kid.acceptanceCriteria).toEqual([
      { id: 'AC-1', text: 'Links resolve', source: `PRD-2 of ${root.id} rev 1` },
      { id: 'AC-2', text: 'own check', source: null },
    ])
    const rev = store.db.prepare(`SELECT spec FROM task_revisions WHERE task_id = ?`).get(kid.id) as { spec: string }
    expect(rev.spec).toContain('Links resolve')
  })

  it('rejects a reference to a PRD criterion that does not exist', () => {
    const { root, res } = planWith([fullSpec({ title: 'Bad ref', acceptanceCriteria: [{ ref: 'PRD-9' }] })])
    expect(expectOk(res).transition).toBe('plan_rejected')
    expect(store.listTasks({ parentId: root.id })).toHaveLength(0)
  })
})

describe('deliveries carry the exact version', () => {
  it('rejects inline text without content', () => {
    const res = deliver(ready(), { kind: 'text', summary: 'S' })
    expect(expectOk(res).transition).toBe('retry')
  })

  it('rejects code without a commit SHA, or without checks', () => {
    expect(expectOk(deliver(ready({ title: 'a' }), { kind: 'git', summary: 'S', branch: 'b' }, [{ name: 't', status: 'pass' }])).transition).toBe('retry')
    expect(expectOk(deliver(ready({ title: 'b' }), { kind: 'git', summary: 'S', commit: 'abc1234' })).transition).toBe('retry')
  })
})

describe('verification against the recorded criteria and the exact delivery', () => {
  function delivered(artifact?: Record<string, unknown>, checks?: unknown[]) {
    const t = ready({ acceptanceCriteria: ['reads well', 'is correct'] })
    expectOk(deliver(t, artifact, checks))
    return store.getTask(t.id)!
  }
  const verify = (t: Task, outcome: unknown) => {
    const c = claim(t, 'agent:v')!
    return expectOk(store.completeStep(c.claim.token, outcome as never, 'agent:v'))
  }
  const ok = (id: string) => ({ id, status: 'pass', evidence: `checked ${id}` })

  it.each([
    ['a missing criterion', [ok('AC-1')], /AC-2: no result/],
    ['an invented criterion', [ok('AC-1'), ok('AC-2'), { criterion: 'Derived: looks nice', status: 'pass', evidence: 'e' }], /not a recorded criterion/],
    ['an unchecked criterion', [ok('AC-1'), { id: 'AC-2', status: 'unchecked', evidence: 'could not run' }], /AC-2: unchecked/],
    ['a failed criterion under a pass verdict', [ok('AC-1'), { id: 'AC-2', status: 'fail', evidence: 'wrong' }], /AC-2: fail/],
    ['missing evidence', [ok('AC-1'), { id: 'AC-2', status: 'pass' }], /AC-2: no evidence/],
  ])('%s prevents verified closure', (_why, results, problem) => {
    const t = delivered()
    expect(verify(t, pass(results)).transition).toBe('verify_retry')
    expect(store.getTask(t.id)!.state).toBe('delivered')
    expect(store.listVerifications(t.id)).toHaveLength(0)
    const note = store.listEvents({ taskId: t.id, limit: 50 }).filter((e) => e.type === 'note').at(-1)!
    expect(String(note.data['text'])).toMatch(problem)
  })

  it('records one result per criterion and the stored version of inline text', () => {
    const t = delivered({ kind: 'text', summary: 'S', content: 'the text' })
    expect(verify(t, pass([ok('AC-1'), { criterion: 'is correct', status: 'pass', evidence: 'by text' }])).transition).toBe('verified')
    const [v] = store.listVerifications(t.id)
    const d = store.latestDelivery(t.id)!
    expect(v!.deliveryId).toBe(d.id)
    expect(v!.criteria.map((c) => [c.id, c.status])).toEqual([['AC-1', 'pass'], ['AC-2', 'pass']])
    expect(v!.subject).toEqual({
      deliveryId: d.id, revision: 1, attempt: 1, kind: 'text',
      contentSha256: createHash('sha256').update('the text').digest('hex'), commit: null, checks: [],
    })
  })

  it('records the commit SHA and checks for code', () => {
    const t = delivered({ kind: 'git', summary: 'S', commit: 'abc1234def' }, [{ name: 'npm test', status: 'pass' }])
    verify(t, pass([ok('AC-1'), ok('AC-2')]))
    expect(store.listVerifications(t.id)[0]!.subject).toEqual(expect.objectContaining({
      kind: 'git', commit: 'abc1234def', checks: [{ name: 'npm test', status: 'pass' }], contentSha256: null,
    }))
  })

  it('stale evidence prevents verified closure', () => {
    const t = delivered()
    // a material spec revision after the delivery, recorded without re-routing (legacy data)
    store.db.prepare(`UPDATE tasks SET revision = 2 WHERE id = ?`).run(t.id)
    store.db.prepare(`INSERT INTO task_revisions(task_id, revision, spec, reason, kind, created_at) VALUES(?,2,'{}','edit','spec',?)`).run(t.id, new Date().toISOString())
    expect(verify(t, pass([ok('AC-1'), ok('AC-2')])).transition).toBe('verify_retry')
    const note = store.listEvents({ taskId: t.id, limit: 50 }).filter((e) => e.type === 'note').at(-1)!
    expect(String(note.data['text'])).toMatch(/stale/)
  })
})

describe('legacy work', () => {
  /** A row written by the old code: no criteria, no deliverable, no scope. */
  function legacy(state: string): Task {
    const t = store.createTask(fullSpec(), OWNER)
    store.db.prepare(`UPDATE tasks SET acceptance_criteria = '[]', deliverable = '', scope = '{}', state = ? WHERE id = ?`).run(state, t.id)
    return store.getTask(t.id)!
  }

  it('confirming criteria on active work keeps its claim, checkpoint and saved output, then verifies that output', () => {
    const t = ready()
    expectOk(deliver(t))
    const saved = store.latestDelivery(t.id)!
    store.db.prepare(`UPDATE tasks SET acceptance_criteria = '[]' WHERE id = ?`).run(t.id) // legacy: nothing recorded
    store.holdIncompleteHandoffs('orchestrator')
    const held = store.getTask(t.id)!
    expect(held.state).toBe('blocked')
    expect(held.blockedReason).toMatch(/^Handoff incomplete: no acceptance criteria recorded/)
    expect(held.blockedReason).toContain(`Owner ${OWNER}`)
    expect(held.blockedReason).toContain(`maop task confirm-criteria ${t.id}`)

    expect(() => store.confirmCriteria(t.id, ['reads well'], 'agent:x')).toThrow(HandoffAuthorityError)
    const confirmed = store.confirmCriteria(t.id, ['reads well'], OWNER)!
    expect(confirmed.state).toBe('delivered')
    expect(confirmed.revision).toBe(2)
    const rev = store.db.prepare(`SELECT kind, reason FROM task_revisions WHERE task_id = ? AND revision = 2`).get(t.id)
    expect(rev).toEqual({ kind: 'criteria', reason: 'criteria confirmed by owner' })
    expect(store.latestDelivery(t.id)!.id).toBe(saved.id) // the saved output is kept ...
    const c = claim(confirmed, 'agent:v')!
    expectOk(store.completeStep(c.claim.token, pass([{ id: 'AC-1', status: 'pass', evidence: 'ok' }]), 'agent:v'))
    expect(store.listVerifications(t.id)[0]!.deliveryId).toBe(saved.id) // ... and is what gets verified
  })

  it('confirming criteria while executing keeps the claim and checkpoint', () => {
    const t = ready()
    const c = claim(t, 'agent:w')!
    store.saveCheckpoint(c.claim.token, { step: 3 })
    store.db.prepare(`UPDATE tasks SET acceptance_criteria = '[]' WHERE id = ?`).run(t.id)
    store.confirmCriteria(t.id, ['reads well'], OWNER)
    expect(store.listClaims(t.id).find((x) => x.id === c.claim.id)!.status).toBe('active')
    expect(store.getCheckpoint(t.id, 'execute')).toEqual({ step: 3 })
    expect(store.getTask(t.id)!.state).toBe('executing')
  })

  it.each(['tasked', 'ready', 'planning'])('incomplete queued work in %s is held in intake before claim', (state) => {
    const t = legacy(state)
    store.holdIncompleteHandoffs('orchestrator')
    expect(store.getTask(t.id)!.state).toBe('intake')
    expect(claim(t, 'agent:w')).toBeNull()
  })
})

describe('criterion references from a brief', () => {
  it("resolve against the planning task's own criteria first, then the source PRD's", () => {
    const root = store.createTask(fullSpec({ title: 'PRD', role: undefined, acceptanceCriteria: [{ id: 'PRD-1', text: 'Docs ship' }] }), OWNER)
    store.transition(root.id, ['tasked'], 'planning', 'test')
    const c1 = claim(root, 'agent:p')!
    store.completeStep(c1.claim.token, {
      status: 'delivered',
      plan: { role: 'implementer', children: [{ ...fullSpec({ title: 'Docs', role: undefined, deliverable: '' }), key: 'docs', acceptanceCriteria: ['Pages cover every command', { ref: 'PRD-1' }] }] },
    } as never, 'agent:p')
    const brief = store.listTasks({ parentId: root.id })[0]!
    expect(brief.acceptanceCriteria.map((c) => c.id)).toEqual(['AC-1', 'AC-2'])
    store.transition(brief.id, ['tasked'], 'planning', 'test')
    const c2 = claim(brief, 'agent:p')!
    const res = expectOk(store.completeStep(c2.claim.token, {
      status: 'delivered',
      plan: { assessment: { size: 'flat', rationale: 'one page' }, parent: { mode: 'assemble' }, children: [{ ...fullSpec({ title: 'Page' }), key: 'page', acceptanceCriteria: [{ ref: 'AC-1' }, { ref: 'PRD-1' }] }] },
    } as never, 'agent:p'))
    expect(res.transition).toBe('planned')
    const page = store.listTasks({ parentId: brief.id })[0]!
    expect(page.acceptanceCriteria.map((c) => [c.text, c.source])).toEqual([
      ['Pages cover every command', `AC-1 of ${brief.id} rev 1`],
      ['Docs ship', `PRD-1 of ${root.id} rev 1`],
    ])
  })
})

describe('blank acceptance criteria (PR #2 review)', () => {
  it.each([['three spaces', '   '], ['a tab and newline', '\t\n']])('a criterion that is only %s is a gap and the task stays unclaimable', (_name, blank) => {
    const t = store.createTask(fullSpec({ acceptanceCriteria: [blank] }), OWNER)
    expect(t.state).toBe('intake')
    expect(store.handoffGaps(t, 'execute').map((g) => g.field)).toContain('acceptanceCriteria')
    store.db.prepare(`UPDATE tasks SET state = 'ready' WHERE id = ?`).run(t.id) // queued anyway (legacy / retry)
    expect(claim(t, 'agent:w')).toBeNull()
    store.holdIncompleteHandoffs('orchestrator')
    expect(store.getTask(t.id)!.state).toBe('intake')
  })

  it('a blank criterion beside real ones is still a gap: every recorded criterion must be observable', () => {
    const t = store.createTask(fullSpec({ acceptanceCriteria: ['tests pass', '   '] }), OWNER)
    expect(store.handoffGaps(t, 'execute').find((g) => g.field === 'acceptanceCriteria')!.message).toMatch(/blank/)
  })

  it('a revision to a blank criterion sends the task back to intake', () => {
    const t = store.createTask(fullSpec(), OWNER)
    expect(store.reviseTask(t.id, { acceptanceCriteria: ['  '] }, 'edit', OWNER)!.state).toBe('intake')
  })

  it('a plan child with a blank criterion is rejected', () => {
    const r = store.createTask(fullSpec({ title: 'PRD', role: undefined }), OWNER)
    store.transition(r.id, ['tasked'], 'planning', 'test')
    const c = claim(r, 'agent:p')!
    const res = store.completeStep(c.claim.token, {
      status: 'delivered',
      plan: { assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'assemble' }, children: [{ ...fullSpec({ title: 'Kid' }), key: 'kid', acceptanceCriteria: ['   '] }] },
    } as never, 'agent:p')
    expect(res.ok).toBe(false) // the plan contract refuses it before the store sees it
    expect(store.listTasks({ parentId: r.id })).toHaveLength(0)
  })
})
