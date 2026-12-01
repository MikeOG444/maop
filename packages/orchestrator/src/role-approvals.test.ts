// A pinned role that changed waits for the owner: the approval is asked in the
// decision inbox (Needs you), applied when approved, and withdrawn when it no
// longer applies. Regression for a PRD that stalled silently after an upgrade
// changed the implementer role's instructions.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import { ProgressContext } from './progress.ts'
import { roleApprovalOf } from './role-approvals.ts'
import { READY_HANDOFF } from '../../core/test/helpers.ts'

let store: Store
let catalog: Catalog
let dir: string
let config: MaopConfig
let orchestrator: Orchestrator
const STALE = 'a'.repeat(64)

beforeEach(() => {
  store = new Store(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'maop-role-approval-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  catalog = loadCatalog(join(dir, 'catalog'))
  config = { ...MaopConfigSchema.parse({}), root: dir, catalogDir: join(dir, 'catalog'), workspacesDir: join(dir, 'ws') }
  orchestrator = new Orchestrator({ config, store, catalog })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function task(): Task {
  return store.createTask(
    { ...READY_HANDOFF, title: 'Implement widget', outcome: 'Widget implemented', owner: 'human:mike', role: 'implementer', acceptanceCriteria: ['tests pass'] },
    'human:mike'
  )
}
const pending = () => store.listDecisions({ status: 'pending' }).filter((d) => roleApprovalOf(d))

it('asks once in the decision inbox, shows it in Needs you and on the task, and approving runs the work', async () => {
  store.pinRole('implementer', STALE, 'human:mike')
  const t = task()
  orchestrator.tick()
  orchestrator.tick()
  const asked = pending()
  expect(asked).toHaveLength(1)
  expect(asked[0]!.title).toBe('Approve the changed implementer role')
  expect(asked[0]!.description).toContain('Implement widget')
  expect(roleApprovalOf(asked[0]!)).toMatchObject({ role: 'implementer', version: catalog.getRole('implementer')!.version, pinned: STALE })

  const ctx = new ProgressContext(store, config)
  expect(ctx.needsYou().map((n) => n.id)).toContain(asked[0]!.id)
  // the PRD's own view includes it too, via the waiting task
  expect(ctx.needsYou(t.id).map((n) => n.id)).toContain(asked[0]!.id)
  expect(ctx.explain(store.getTask(t.id)!)).toMatchObject({ kind: 'owner', ownerAction: { kind: 'decision', id: asked[0]!.id } })

  // approve from the dashboard's generic decision endpoint
  const app = createApp({ config, store, catalog })
  const res = await app.request(`/api/decisions/${asked[0]!.id}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'approved', by: 'human:mike' }),
  })
  expect(res.status).toBe(200)
  orchestrator.tick()
  expect(store.getRolePin('implementer')!.version).toBe(catalog.getRole('implementer')!.version)
  expect(store.getRolePin('implementer')!.approvedBy).toBe('human:mike')
  orchestrator.tick()
  expect(store.getTask(t.id)!.state).toBe('ready')
  expect(pending()).toHaveLength(0)
})

it('is withdrawn when the role is pinned another way (maop roles pin)', () => {
  store.pinRole('implementer', STALE, 'human:mike')
  task()
  orchestrator.tick()
  expect(pending()).toHaveLength(1)
  store.pinRole('implementer', catalog.getRole('implementer')!.version, 'human:mike')
  orchestrator.tick()
  expect(pending()).toHaveLength(0)
  const d = store.listDecisions({}).find((x) => roleApprovalOf(x))!
  expect(d.note).toMatch(/withdrawn: the role was approved another way/)
})

it('a denied version is not asked again, and the work stays held', () => {
  store.pinRole('implementer', STALE, 'human:mike')
  const t = task()
  orchestrator.tick()
  store.resolveDecision(pending()[0]!.id, 'denied', 'human:mike', 'not yet')
  orchestrator.tick()
  orchestrator.tick()
  expect(pending()).toHaveLength(0)
  expect(store.getTask(t.id)!.state).toBe('tasked')
  expect(store.getRolePin('implementer')!.version).toBe(STALE)
})

it('does not ask when nothing waits for the changed role', () => {
  store.pinRole('implementer', STALE, 'human:mike')
  orchestrator.tick()
  expect(pending()).toHaveLength(0)
})
