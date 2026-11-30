import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, type WorkerOutcome } from '@maop/core'
import type { Catalog } from '@maop/catalog'
import { createApp } from '@maop/orchestrator'
import { evaluatePoolRun } from '../src/demo-evidence.ts'
import { ANY_VERSION, READY_HANDOFF } from '../../core/test/helpers.ts'

const A = 'agent:pool-1-aaaa'
const B = 'agent:pool-2-bbbb'

let store: Store
let clock: number

beforeEach(() => {
  store = new Store(':memory:')
  clock = Date.parse('2026-01-01T00:00:00.000Z')
})

afterEach(() => {
  store.close()
})

const delivered: WorkerOutcome = { status: 'delivered', artifact: { kind: 'text', summary: 's', content: 'c' } }
/** A child's deliverable: its summary names it, so expected-artifact matching can find it. */
const deliverable = (name: string): WorkerOutcome => ({ status: 'delivered', artifact: { kind: 'text', summary: name, content: `${name} body` } })
/** Every task here records READY_HANDOFF's single criterion. */
const passed: WorkerOutcome = {
  status: 'delivered',
  verification: { verdict: 'pass', criteria: [{ criterion: 'it is done', status: 'pass', evidence: 'checked' }] },
}

/** Pin a claim's start, its run's end, and any verification to the fake clock. */
function stamp(table: string, column: string, where: string, id: string): void {
  clock += 1000
  store.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${where} = ?`).run(new Date(clock).toISOString(), id)
}

function claim(taskId: string, agentId: string) {
  const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId, roles: ['planner', 'implementer', 'verifier'], taskId })
  if (!asg) throw new Error(`no claim on ${taskId} for ${agentId}`)
  stamp('claims', 'claimed_at', 'id', asg.claim.id)
  return asg.claim
}

function finish(c: { id: string; token: string }, outcome: WorkerOutcome): void {
  const res = store.completeStep(c.token, outcome)
  if (!res.ok) throw new Error(res.reason)
  stamp('runs', 'created_at', 'claim_id', c.id)
  stamp('verifications', 'created_at', 'task_id', res.task.id)
}

function route(taskId: string): void {
  store.transition(taskId, ['tasked'], 'ready', 'orchestrator')
}

function close(taskId: string): void {
  store.recordPresentation(taskId, 'orchestrator')
}

function poolEvent(type: string, data: Record<string, unknown>): void {
  store.db
    .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
    .run(`ev_${Math.random()}`, null, type, 'pool', JSON.stringify(data), new Date().toISOString())
}

interface Shape {
  parallel?: boolean
  dependencies?: boolean
  exit?: { code: number | null; signal: string | null } | null
}

/** Drive a whole planned run through the real store; returns the parent id. */
function run({ parallel = true, dependencies = true, exit = { code: 0, signal: null } }: Shape = {}): string {
  for (const id of [A, B]) {
    store.upsertWorker({ id, name: id, roles: ['planner', 'implementer', 'verifier'], runner: 'mock' })
    poolEvent(EVENT.POOL_WORKER_STARTED, { workerId: id.slice('agent:'.length) })
  }
  const parent = store.createTask({ ...READY_HANDOFF, title: 'PRD', outcome: 'O', owner: 'human:demo' }, 'human:demo')
  store.transition(parent.id, ['tasked'], 'planning', 'orchestrator')
  const spec = { ...READY_HANDOFF, outcome: 'O', owner: 'human:demo', role: 'implementer' }
  finish(claim(parent.id, A), {
    status: 'delivered',
    plan: {
      role: 'implementer',
      children: [
        { ...spec, title: 'one', key: 'a' },
        { ...spec, title: 'two', key: 'b' },
        { ...spec, title: 'three', dependsOn: dependencies ? ['a', 'b'] : [] },
      ],
    },
  })
  const kid = (title: string) => store.listTasks({ parentId: parent.id }).find((t) => t.title === title)!.id
  const [one, two, three] = [kid('one'), kid('two'), kid('three')]
  route(one)
  route(two)
  const first = claim(one, A)
  if (parallel) {
    const second = claim(two, B)
    finish(first, deliverable('one'))
    finish(second, deliverable('two'))
  } else {
    finish(first, deliverable('one'))
    finish(claim(two, B), deliverable('two'))
  }
  finish(claim(one, B), passed)
  finish(claim(two, A), passed)
  route(three)
  finish(claim(three, A), deliverable('three'))
  finish(claim(three, B), passed)
  for (const id of [one, two, three]) close(id)
  store.transition(parent.id, ['tasked'], 'ready', 'orchestrator')
  finish(claim(parent.id, A), delivered)
  finish(claim(parent.id, B), passed)
  close(parent.id)
  for (const id of [A, B]) {
    store.markWorkerOffline(id, id)
    if (exit) poolEvent(EVENT.POOL_WORKER_STOPPED, { workerId: id.slice('agent:'.length), ...exit })
  }
  return parent.id
}

const EXPECTED = ['one', 'two', 'three'].map((name) => ({ name, pattern: new RegExp(`^${name}$`, 'm') }))

async function failures(parentId: string, expected = EXPECTED): Promise<string[]> {
  const app = createApp({ config: { ...MaopConfigSchema.parse({}), root: '/' }, store, catalog: { listRoles: () => [] } as unknown as Catalog })
  const checks = await evaluatePoolRun(store, parentId, { fetchPath: async (path) => app.request(path), expected })
  return checks.filter((c) => !c.ok).map((c) => c.id)
}

/** Rewrite the parent's verified delivery's links in place. */
function editLinks(parentId: string, edit: (links: Record<string, unknown>[]) => Record<string, unknown>[]): void {
  const d = store.latestDelivery(parentId)!
  const artifact = { ...d.artifact, links: edit(d.artifact.links as unknown as Record<string, unknown>[]) }
  store.db.prepare(`UPDATE deliveries SET artifact = ? WHERE id = ?`).run(JSON.stringify(artifact), d.id)
}

describe('evaluatePoolRun (demo pass criteria)', () => {
  it('fails when the parent delivery links no finished work', async () => {
    const parentId = run()
    editLinks(parentId, () => [])
    expect(await failures(parentId)).toEqual(['parent-links'])
  })

  it('fails when a link points at a version that is not the verified one', async () => {
    const parentId = run()
    const other = store.latestDelivery(parentId)!.id
    editLinks(parentId, (links) => links.map((l, i) => (i === 0 ? { ...l, deliveryId: other, href: `/api/deliveries/${other}` } : l)))
    expect(await failures(parentId)).toEqual(['parent-links'])
  })

  it('fails when a link does not resolve', async () => {
    const parentId = run()
    editLinks(parentId, (links) => links.map((l, i) => (i === 0 ? { ...l, href: '/api/deliveries/d_gone' } : l)))
    expect(await failures(parentId)).toEqual(['parent-links'])
  })

  it('fails when an expected deliverable is not among the linked artifacts', async () => {
    expect(await failures(run(), [...EXPECTED, { name: 'four', pattern: /^four$/m }])).toEqual(['parent-links'])
  })

  it('fails when the expected deliverable is linked but empty', async () => {
    const parentId = run()
    const kid = store.listTasks({ parentId }).find((t) => t.title === 'one')!
    const d = store.listDeliveries(kid.id).at(-1)!
    store.db.prepare(`UPDATE deliveries SET artifact = ? WHERE id = ?`).run(JSON.stringify({ kind: 'none', summary: 'one' }), d.id)
    // the parent link no longer matches what resolves, and nothing carries 'one'
    expect(await failures(parentId)).toEqual(['parent-links'])
  })

  it('fails when two expected deliverables could only be the same artifact', async () => {
    const expected = [{ name: 'first', pattern: /^one$/m }, { name: 'also first', pattern: /^one$/m }]
    expect(await failures(run(), expected)).toEqual(['parent-links'])
  })

  it('fails when a verification was recorded against criteria the task never recorded', async () => {
    const parentId = run()
    const kid = store.listTasks({ parentId })[0]!
    store.db
      .prepare(`UPDATE verifications SET criteria = ? WHERE task_id = ?`)
      .run(JSON.stringify([{ id: 'AC-9', criterion: 'Derived: looks nice', status: 'pass', evidence: 'e' }]), kid.id)
    expect(await failures(parentId)).toEqual(['handoff'])
  })

  it('fails when a planned job ended up outside the parent project', async () => {
    const parentId = run()
    const kid = store.listTasks({ parentId })[0]!
    store.db.prepare(`UPDATE tasks SET project = 'default-ish' WHERE id = ?`).run(kid.id)
    expect(await failures(parentId)).toEqual(['project'])
  })

  it('passes a planned, parallel, independently verified run whose workers exited on their own', async () => {
    expect(await failures(run())).toEqual([])
  })

  it('fails when the independent jobs ran one after the other', async () => {
    expect(await failures(run({ parallel: false }))).toEqual(['parallel'])
  })

  it('fails when the plan carried no sibling dependency', async () => {
    expect(await failures(run({ dependencies: false }))).toEqual(['planner-dependencies'])
  })

  it('fails when dependencies were added by revising a task instead of by the plan', async () => {
    const parentId = run()
    poolEvent(EVENT.TASK_REVISED, {})
    store.db.prepare(`UPDATE events SET task_id = ? WHERE type = ?`).run(parentId, EVENT.TASK_REVISED)
    expect(await failures(parentId)).toEqual(['planner-dependencies'])
  })

  it.each([
    ['is still running', null],
    ['was signalled', { code: null, signal: 'SIGTERM' }],
    ['crashed', { code: 1, signal: null }],
  ])('fails when a worker %s', async (_name, exit) => {
    expect(await failures(run({ exit }))).toEqual(['self-exit'])
  })
})
