import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, Store, type Task } from '../src/index.ts'
import { ANY_VERSION, expectOk, fullSpec } from './helpers.ts'

let store: Store
beforeEach(() => {
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
})

function plan(parent: Task, children: unknown[]): Task[] {
  if (parent.state === 'tasked') store.transition(parent.id, ['tasked'], 'planning', 'test')
  const c = store.claimNext({ agentId: 'agent:p', roles: ['planner'], roleVersions: ANY_VERSION, taskId: parent.id })!
  expectOk(store.completeStep(c.claim.token, { status: 'delivered', plan: { role: 'implementer', children: children as never } }, 'agent:p'))
  return store.listTasks({ parentId: parent.id })
}

describe('the durable work tree', () => {
  it('children record root, root revision, depth and requirements', () => {
    const root = store.createTask(fullSpec({ title: 'PRD', role: undefined }), 'human:mike')
    const [brief] = plan(root, [{ ...fullSpec({ title: 'Brief', role: undefined }), requirements: ['R1'] }])
    expect(brief!.lineage).toEqual({ rootId: root.id, rootRevision: 1, depth: 1, requirements: ['R1'] })
    const [grandchild] = plan(brief!, [fullSpec({ title: 'Leaf' })])
    expect(grandchild!.lineage).toEqual({ rootId: root.id, rootRevision: 1, depth: 2, requirements: [] })
    expect(store.depthOf(grandchild!)).toBe(2)
    expect(store.rootOf(grandchild!.id).id).toBe(root.id)
  })

  it('descendants lists the whole tree breadth-first, excluding the root', () => {
    const root = store.createTask(fullSpec({ title: 'PRD', role: undefined }), 'human:mike')
    const [a, b] = plan(root, [fullSpec({ title: 'A', role: undefined }), fullSpec({ title: 'B' })])
    const [a1] = plan(a!, [fullSpec({ title: 'A1' })])
    expect(store.descendants(root.id).map((t) => t.title)).toEqual(['A', 'B', 'A1'])
    void b
    void a1
  })

  it('opens a v3 database and computes depth for legacy rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maop-v3-'))
    try {
      const path = join(dir, 'maop.db')
      const s1 = new Store(path)
      const parent = s1.createTask(fullSpec({ title: 'Legacy parent' }), 'human:mike')
      const child = s1.createTask(fullSpec({ title: 'Legacy child', parentId: parent.id }), 'human:mike')
      // as a v3 store wrote them: no lineage, older schema version
      s1.db.prepare(`UPDATE tasks SET lineage = NULL`).run()
      s1.db.prepare(`UPDATE meta SET value = '3' WHERE key = 'schema_version'`).run()
      s1.close()
      const s2 = new Store(path)
      expect((s2.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string }).value).toBe(String(SCHEMA_VERSION))
      expect(SCHEMA_VERSION).toBe(5)
      const c = s2.getTask(child.id)!
      expect(c.lineage).toBeNull()
      expect(s2.depthOf(c)).toBe(1)
      expect(s2.rootOf(c.id).id).toBe(parent.id)
      expect(s2.listPlans(parent.id)).toEqual([])
      s2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
