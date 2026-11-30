// Parent closing: an assembled parent's delivery is built by MAOP from the
// exact verified child outputs (no execution agent), a combined one by its
// role; both are verified independently against the parent's OWN recorded
// criteria, and a failed criterion keeps the parent open.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { Orchestrator } from './orchestrator.ts'
import { ANY_VERSION, fullSpec } from '../../core/test/helpers.ts'

let dir: string
let store: Store
let orchestrator: Orchestrator
let catalog: Catalog
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-closing-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  orchestrator = new Orchestrator({ config: { ...MaopConfigSchema.parse({}), root: dir }, store, catalog })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const ROOT_CRITERIA = [
  { id: 'PRD-1', text: 'The guide covers upload' },
  { id: 'PRD-2', text: 'The guide covers coach feedback' },
]
const kid = (key: string) => ({ ...fullSpec({ title: key }), key })

function claim(t: Task, agentId: string) {
  const c = store.claimNext({ agentId, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })
  if (!c) throw new Error(`no claim on ${t.title} (${store.getTask(t.id)!.state})`)
  return c.claim.token
}
function rootWith(children: unknown[], parent: unknown = { mode: 'assemble' }): Task {
  const r = store.createTask(fullSpec({ title: 'PRD', role: undefined, acceptanceCriteria: ROOT_CRITERIA }), 'human:mike')
  orchestrator.tick() // tasked -> planning
  store.completeStep(claim(r, 'agent:p'), { status: 'delivered', plan: { assessment: { size: 'flat', rationale: 'r' }, parent, children } as never }, 'agent:p')
  return store.getTask(r.id)!
}
const results = (t: Task, failing: string[] = []) => ({
  status: 'delivered' as const,
  verification: {
    verdict: failing.length ? ('fail' as const) : ('pass' as const),
    criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: failing.includes(c.id) ? ('fail' as const) : ('pass' as const), evidence: `checked ${c.id}` })),
  },
})
/** Execute and pass every routed child of `root`. */
function finishChildren(root: Task): void {
  orchestrator.tick()
  for (const k of store.listTasks({ parentId: root.id })) {
    if (k.state !== 'ready') continue
    store.completeStep(claim(k, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: `${k.title} output`, content: `${k.title} body` } }, 'agent:w')
    store.completeStep(claim(k, 'agent:v'), results(k), 'agent:v')
  }
  orchestrator.tick()
}

describe('assembled parents', () => {
  it('assembles a parent once every child is verified, with links and no agent run', () => {
    const root = rootWith([kid('a'), kid('b')])
    orchestrator.tick()
    expect(store.getTask(root.id)!.state).toBe('tasked') // waits for its children
    finishChildren(root)
    const after = store.getTask(root.id)!
    expect(after.state).toBe('delivered')
    const d = store.latestDelivery(root.id)!
    expect(d.createdBy).toBe('maop:assembler')
    expect(d.artifact.summary).toBe('Assembled from 2 verified child outputs')
    expect(d.artifact.links!.map((l) => l.title).sort()).toEqual(['a', 'b'])
    expect(store.listRuns({ taskId: root.id }).filter((r) => r.step === 'execute' && r.transition === 'delivered')).toEqual([])
  })

  it('an independent verifier passes it against its own criteria, and it closes with links', () => {
    const root = rootWith([kid('a')])
    finishChildren(root)
    store.completeStep(claim(root, 'agent:v'), results(root), 'agent:v')
    orchestrator.tick()
    const done = store.getTask(root.id)!
    expect(done.state).toBe('done')
    const [v] = store.listVerifications(root.id)
    expect(v!.criteria.map((c) => c.id)).toEqual(['PRD-1', 'PRD-2'])
    expect(v!.deliveryId).toBe(store.latestDelivery(root.id)!.id)
  })

  it('all children pass while the parent stays open; adding the missing work passes the original criterion', () => {
    const root = rootWith([kid('upload')])
    finishChildren(root)
    // every child passed, but the parent's own PRD-2 is unmet
    store.completeStep(claim(root, 'agent:v'), results(root, ['PRD-2']), 'agent:v')
    const open = store.getTask(root.id)!
    expect(open.state).toBe('blocked')
    expect(open.blockedReason).toMatch(/^Parent criteria unmet: PRD-2 The guide covers coach feedback/)
    expect(open.blockedReason).toContain('Every child passed')
    const uploadBefore = store.listTasks({ parentId: root.id })[0]!

    // add the missing work: same key kept, one new key
    store.requestReplan(root.id, 'human:mike', 'PRD-2 needs coach feedback work')
    store.completeStep(claim(root, 'agent:p'), { status: 'delivered', plan: { assessment: { size: 'flat', rationale: 'add coach feedback' }, parent: { mode: 'assemble' }, children: [kid('upload'), kid('coach')] } as never }, 'agent:p')
    const upload = store.getTask(uploadBefore.id)!
    expect([upload.state, upload.revision]).toEqual([uploadBefore.state, uploadBefore.revision]) // untouched
    finishChildren(root)
    expect(store.getTask(root.id)!.state).toBe('delivered') // reassembled
    store.completeStep(claim(root, 'agent:v'), results(root), 'agent:v')
    orchestrator.tick()
    const closed = store.getTask(root.id)!
    expect(closed.state).toBe('done')
    expect(closed.revision).toBe(1) // the original criteria, never revised
    expect(closed.acceptanceCriteria).toEqual(store.getTask(root.id)!.acceptanceCriteria)
    const links = store.latestDelivery(root.id)!.artifact.links!
    expect(links.map((l) => l.title).sort()).toEqual(['coach', 'upload'])
    for (const l of links) expect(store.listVerifications(l.taskId).at(-1)!.deliveryId).toBe(l.deliveryId)
  })

  it('names a child that can no longer finish instead of waiting silently', () => {
    const root = rootWith([kid('a'), kid('b')])
    const b = store.listTasks({ parentId: root.id }).find((k) => k.planKey === 'b')!
    store.cancelTask(b.id, 'human:mike', 'not needed')
    orchestrator.tick()
    const blocked = store.getTask(root.id)!
    expect(blocked.state).toBe('blocked')
    expect(blocked.blockedReason).toBe(`Child 'b' is canceled and can no longer finish: replace it under a new key, or omit it, with maop task replan ${root.id}`)
  })
})

describe('combined parents', () => {
  it('are executed by their role and verified against their own criteria', () => {
    const root = rootWith([kid('a')], { mode: 'combine', role: 'implementer' })
    expect([root.closing, root.role]).toEqual(['combine', 'implementer'])
    finishChildren(root)
    expect(store.getTask(root.id)!.state).toBe('ready')
    store.completeStep(claim(root, 'agent:w2'), { status: 'delivered', artifact: { kind: 'text', summary: 'guide', content: 'one guide' } }, 'agent:w2')
    store.completeStep(claim(root, 'agent:v'), results(root), 'agent:v')
    orchestrator.tick()
    expect(store.getTask(root.id)!.state).toBe('done')
    expect(store.listVerifications(root.id)[0]!.criteria.map((c) => c.id)).toEqual(['PRD-1', 'PRD-2'])
  })
})
