import { expect, it } from 'vitest'
import { MaopConfigSchema, Store } from '@maop/core'
import type { Catalog } from '@maop/catalog'
import { createApp } from './api.ts'
import { Orchestrator } from './orchestrator.ts'
import { READY_HANDOFF } from '../../core/test/helpers.ts'

const OWNER = 'human:mike'
function setup() {
  const store = new Store(':memory:')
  const config = { ...MaopConfigSchema.parse({}), root: '/' }
  const catalog = { listRoles: () => [], getRole: () => undefined } as unknown as Catalog
  return { store, app: createApp({ config, store, catalog }), orchestrator: new Orchestrator({ config, store, catalog }) }
}
const post = (app: ReturnType<typeof createApp>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

it('direct creation without criteria parks in intake; the task view names the gap, who resolves it and the next action', async () => {
  const { store, app } = setup()
  const res = await post(app, '/api/tasks', { title: 'T', outcome: 'O', owner: OWNER, role: 'implementer', deliverable: 'text', scope: { notes: 's' } })
  expect(res.status).toBe(201)
  const created = (await res.json()) as { id: string; state: string }
  expect(created.state).toBe('intake')
  const view = (await (await app.request(`/api/tasks/${created.id}`)).json()) as { handoff: { ready: boolean; gaps: { field: string; resolver: string; nextAction: string }[] } }
  expect(view.handoff.ready).toBe(false)
  expect(view.handoff.gaps).toEqual([expect.objectContaining({ field: 'acceptanceCriteria', resolver: OWNER, nextAction: expect.stringContaining('maop task revise') })])
  store.close()
})

it('a material revision by someone other than the owner is refused with 403', async () => {
  const { store, app } = setup()
  const t = store.createTask({ ...READY_HANDOFF, title: 'T', outcome: 'O', owner: OWNER, role: 'implementer' }, OWNER)
  const res = await post(app, `/api/tasks/${t.id}/revise`, { patch: { outcome: 'other' }, reason: 'r', by: 'human:eve' })
  expect(res.status).toBe(403)
  store.close()
})

it('the owner confirms criteria for legacy delivered work; others are refused', async () => {
  const { store, app, orchestrator } = setup()
  const t = store.createTask({ ...READY_HANDOFF, title: 'T', outcome: 'O', owner: OWNER, role: 'implementer' }, OWNER)
  store.db.prepare(`UPDATE tasks SET acceptance_criteria = '[]', state = 'delivered' WHERE id = ?`).run(t.id)
  orchestrator.tick()
  expect(store.getTask(t.id)!.state).toBe('blocked')
  expect((await post(app, `/api/tasks/${t.id}/confirm-criteria`, { criteria: ['done'], by: 'human:eve' })).status).toBe(403)
  const ok = await post(app, `/api/tasks/${t.id}/confirm-criteria`, { criteria: ['done'], by: OWNER })
  expect(ok.status).toBe(200)
  expect(((await ok.json()) as { state: string }).state).toBe('tasked') // no delivery recorded: re-routes
  store.close()
})

it('the orchestrator holds incomplete queued work before any worker can claim it', () => {
  const { store, orchestrator } = setup()
  const t = store.createTask({ ...READY_HANDOFF, title: 'T', outcome: 'O', owner: OWNER, role: 'implementer' }, OWNER)
  store.db.prepare(`UPDATE tasks SET scope = '{}', state = 'ready' WHERE id = ?`).run(t.id)
  orchestrator.tick()
  expect(store.getTask(t.id)!.state).toBe('intake')
  const note = store.listEvents({ taskId: t.id, limit: 50 }).find((e) => e.type === 'note' && String(e.data['text']).startsWith('Handoff incomplete:'))
  expect(String(note!.data['text'])).toContain('no scope recorded')
  store.close()
})

it('POST /api/tasks/:id/replan returns a planned task to planning, and refuses one never planned', async () => {
  const { store, app } = setup()
  const never = store.createTask({ ...READY_HANDOFF, title: 'T', outcome: 'O', owner: OWNER, role: 'implementer' }, OWNER)
  expect((await post(app, `/api/tasks/${never.id}/replan`, { reason: 'r', by: OWNER })).status).toBe(409)
  const root = store.createTask({ ...READY_HANDOFF, title: 'PRD', outcome: 'O', owner: OWNER }, OWNER)
  store.createTask({ ...READY_HANDOFF, title: 'Kid', outcome: 'O', owner: OWNER, role: 'implementer', parentId: root.id }, OWNER)
  const res = await post(app, `/api/tasks/${root.id}/replan`, { reason: 'add the missing work', by: OWNER })
  expect(res.status).toBe(200)
  expect(((await res.json()) as { state: string }).state).toBe('planning')
  store.close()
})
