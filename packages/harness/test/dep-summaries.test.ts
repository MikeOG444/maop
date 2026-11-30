// Regression (live release demo): a task depending on an ASSEMBLED parent got
// only "Assembled from 2 verified child outputs" — the assembled delivery
// carries links, not content — so the support-replies writer had no page
// names or text and blocked. Dependency summaries must follow the links to
// each verified part's summary and content, down nested assemblies.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store, type Task } from '@maop/core'
import { dependencySummaries } from '../src/worker.ts'
import { ANY_VERSION, fullSpec } from '../../core/test/helpers.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
})

const claim = (t: Task, a: string) => store.claimNext({ agentId: a, roles: ['planner', 'implementer', 'verifier'], roleVersions: ANY_VERSION, taskId: t.id })!.claim.token
const pass = (t: Task) => ({ status: 'delivered' as const, verification: { verdict: 'pass' as const, criteria: store.getTask(t.id)!.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass' as const, evidence: 'ok' })) } })

it('a dependency that was assembled shows each verified part, with its content', () => {
  const docs = store.createTask(fullSpec({ title: 'User documentation', role: undefined }), 'human:mike')
  store.transition(docs.id, ['tasked'], 'planning', 'test')
  store.completeStep(claim(docs, 'agent:p'), {
    status: 'delivered',
    plan: { assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'assemble' }, children: [{ ...fullSpec({ title: 'Command Reference' }), key: 'ref' }, { ...fullSpec({ title: 'Safety and Undo' }), key: 'undo' }] },
  } as never, 'agent:p')
  for (const k of store.listTasks({ parentId: docs.id })) {
    store.transition(k.id, ['tasked'], 'ready', 'test')
    store.completeStep(claim(k, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: `${k.title} page`, content: `## ${k.title}\nThe ${k.title} text.` } }, 'agent:w')
    store.completeStep(claim(k, 'agent:v'), pass(k), 'agent:v')
  }
  expect(store.assembleParent(docs.id)).not.toBeNull()
  const replies = store.createTask(fullSpec({ title: 'Support replies', deps: [docs.id] }), 'human:mike')

  const text = dependencySummaries(store, replies).join('\n')
  expect(text).toContain('"User documentation"')
  expect(text).toContain('Assembled from 2 verified child outputs')
  for (const title of ['Command Reference', 'Safety and Undo']) {
    expect(text).toContain(`Verified part "${title}"`)
    expect(text).toContain(`## ${title}`)
    expect(text).toContain(`The ${title} text.`)
  }
})

it('caps the total dependency content in one prompt', () => {
  const big = 'x'.repeat(11_000)
  const deps = Array.from({ length: 12 }, (_, i) => {
    const t = store.createTask(fullSpec({ title: `Dep ${i}` }), 'human:mike')
    store.transition(t.id, ['tasked'], 'ready', 'test')
    store.completeStep(claim(t, 'agent:w'), { status: 'delivered', artifact: { kind: 'text', summary: 's', content: big } }, 'agent:w')
    return t.id
  })
  const t = store.createTask(fullSpec({ title: 'Consumer', deps }), 'human:mike')
  const text = dependencySummaries(store, t).join('\n')
  expect(text.length).toBeLessThan(70_000)
  expect(text).toContain('[dependency content truncated')
})
