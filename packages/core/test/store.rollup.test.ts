import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, type Task } from '../src/index.ts'
import { clearRunAfter, expectOk, fullSpec, ANY_VERSION } from './helpers.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

const text = (summary: string, content: string) => ({ status: 'delivered' as const, artifact: { kind: 'text' as const, summary, content } })
/** One result per recorded criterion; a fail verdict fails the last one. */
const verdict = (task: Task, v: 'pass' | 'fail') => ({
  status: 'delivered' as const,
  verification: {
    verdict: v,
    criteria: task.acceptanceCriteria.map((c, i, all) => ({
      id: c.id,
      status: v === 'fail' && i === all.length - 1 ? ('fail' as const) : ('pass' as const),
      evidence: `checked ${c.id}`,
    })),
  },
})

function claim(task: Task, agentId: string) {
  const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId, roles: ['planner', 'implementer', 'verifier'], taskId: task.id })
  if (!asg) throw new Error(`no claim on ${task.title}`)
  return asg.claim.token
}

/** Plan a parent into two children; returns the parent and children by title. */
function planned() {
  const parent = store.createTask(fullSpec({ title: 'PRD', role: undefined }), 'human:mike')
  store.transition(parent.id, ['tasked'], 'planning', 'test')
  expectOk(
    store.completeStep(claim(parent, 'agent:p'), {
      status: 'delivered',
      plan: { role: 'implementer', children: [fullSpec({ title: 'Ref' }), fullSpec({ title: 'FAQ' })] },
    })
  )
  const kid = (t: string) => store.listTasks({ parentId: parent.id }).find((k) => k.title === t)!
  return { parent: store.getTask(parent.id)!, ref: kid('Ref'), faq: kid('FAQ') }
}

function deliverAndVerify(task: Task, content: string, outcome: 'pass' | 'fail' = 'pass') {
  if (store.getTask(task.id)!.state === 'tasked') store.transition(task.id, ['tasked'], 'ready', 'test')
  clearRunAfter(store, task.id)
  expectOk(store.completeStep(claim(task, 'agent:w'), text(`${task.title} v`, content)))
  expectOk(store.completeStep(claim(task, 'agent:v'), verdict(task, outcome)))
}

describe('a parent delivery links to the exact verified versions of its planned children', () => {
  it('records one link per child, to the delivery its passing verification checked', () => {
    const { parent, ref, faq } = planned()
    deliverAndVerify(ref, 'first draft', 'fail') // rework: this version must NOT be linked
    deliverAndVerify(ref, 'the command reference')
    deliverAndVerify(faq, 'the FAQ')

    store.transition(parent.id, ['tasked'], 'ready', 'test')
    expectOk(store.completeStep(claim(parent, 'agent:w'), text('Closing summary', 'all done')))

    const links = store.latestDelivery(parent.id)!.artifact.links!
    expect(links.map((l) => l.title).sort()).toEqual(['FAQ', 'Ref'])
    for (const link of links) {
      const passing = store.listVerifications(link.taskId).filter((v) => v.verdict === 'pass').at(-1)!
      expect(link.verificationId).toBe(passing.id)
      expect(link.deliveryId).toBe(passing.deliveryId)
      expect(link.href).toBe(`/api/deliveries/${link.deliveryId}`)
      expect(store.getDelivery(link.deliveryId)!.taskId).toBe(link.taskId)
    }
    const refLink = links.find((l) => l.title === 'Ref')!
    expect(store.getDelivery(refLink.deliveryId)!.artifact.content).toBe('the command reference')
    expect(refLink.attempt).toBe(2)
  })

  it('ignores links an agent puts in its own artifact', () => {
    const task = store.createTask(fullSpec({ title: 'Leaf' }), 'human:mike')
    store.transition(task.id, ['tasked'], 'ready', 'test')
    const forged = {
      taskId: 't_x', title: 'x', deliveryId: 'd_x', verificationId: 'v_x', revision: 1, attempt: 1, summary: 's', href: '/elsewhere',
    }
    expectOk(
      store.completeStep(claim(task, 'agent:w'), {
        status: 'delivered',
        artifact: { kind: 'text', summary: 's', content: 'c', links: [forged] },
      })
    )
    expect(store.latestDelivery(task.id)!.artifact.links).toBeUndefined()
  })
})
