// Active-by-default views, archive semantics, and the cleanup / retention /
// storage API, against a real temp root (file database + workspaces dir).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, purgedBeforeKey, Store, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import type { Hono } from 'hono'
import { createApp } from './api.ts'
import { RetentionLoop } from './retention.ts'
import { fullSpec } from '../../core/test/helpers.ts'

const DAY = 86_400_000
let root: string
let store: Store
let catalog: Catalog
let config: MaopConfig
let app: Hono

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'maop-api-cleanup-'))
  const catalogDir = join(root, 'catalog')
  scaffoldDefaultCatalog(catalogDir)
  catalog = loadCatalog(catalogDir)
  config = {
    ...MaopConfigSchema.parse({}),
    root,
    catalogDir,
    dbPath: join(root, '.maop', 'maop.db'),
    workspacesDir: join(root, '.maop', 'workspaces'),
  }
  mkdirSync(config.workspacesDir, { recursive: true })
  store = new Store(config.dbPath)
  app = createApp({ config, store, catalog })
})

afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

function age(id: string, days: number): void {
  store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() - days * DAY).toISOString(), id)
}

function done(project: string, days: number, title = 'finished'): Task {
  const t = store.createTask(fullSpec({ project, title }), 'orchestrator')
  store.transition(t.id, ['tasked'], 'done', 'orchestrator')
  age(t.id, days)
  return store.getTask(t.id)!
}

async function get(path: string): Promise<any> {
  const res = await app.request(path)
  expect(res.status, path).toBe(200)
  return res.json()
}

async function send(method: string, path: string, body: unknown): Promise<Response> {
  return app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

const ids = (b: { tasks: { id: string }[] }) => b.tasks.map((t) => t.id).sort()

describe('active-by-default board and attention', () => {
  it('shows current work and the last day of finished work; history shows the rest', async () => {
    store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'legacy' }, 'test')
    const running = store.createTask(fullSpec({ project: 'alpha', title: 'running' }), 'orchestrator')
    const justDone = done('alpha', 0.1, 'just done')
    const oldDone = done('alpha', 3, 'old done')

    const board = await get('/api/board')
    expect(ids(board)).toEqual([running.id, justDone.id].sort())
    expect(board.hidden).toEqual({ finished: 1, archived: 0 })
    expect(board.scope).toMatchObject({ history: false, includeArchived: false })

    const hist = await get('/api/board?history=1')
    expect(ids(hist)).toEqual([running.id, justDone.id, oldDone.id].sort())
    expect(hist.hidden).toEqual({ finished: 0, archived: 0 })
  })

  it('an archived project leaves the default board and attention; its history stays available', async () => {
    store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'legacy' }, 'test')
    store.projects.register({ id: 'old', name: 'Old', path: null, source: 'legacy' }, 'test')
    const live = store.createTask(fullSpec({ project: 'alpha', title: 'live' }), 'orchestrator')
    const finished = done('old', 0.1, 'finished in old')
    store.createDecision({ taskId: finished.id, title: 'about the old project', requestedBy: 'agent:w1' })
    const liveDecision = store.createDecision({ taskId: live.id, title: 'about alpha', requestedBy: 'agent:w1' })

    // before archiving, the recent result and its decision are on the board
    expect(ids(await get('/api/board'))).toEqual([live.id, finished.id].sort())
    expect((await get('/api/attention')).length).toBe(2)

    store.projects.archive('old', 'human:test')
    const board = await get('/api/board')
    expect(ids(board)).toEqual([live.id])
    expect(board.hidden.archived).toBe(1)
    expect(board.needsYou.map((n: { id: string }) => n.id)).toEqual([liveDecision.id])
    expect((await get('/api/attention')).map((n: { id: string }) => n.id)).toEqual([liveDecision.id])

    // history on: everything, archived projects included
    expect(ids(await get('/api/board?history=1'))).toEqual([live.id, finished.id].sort())
    expect((await get('/api/attention?history=1')).length).toBe(2)
    expect(ids(await get('/api/board?includeArchived=1'))).toEqual([live.id, finished.id].sort())
    // the record itself is untouched
    expect((await get(`/api/tasks/${finished.id}`)).task.id).toBe(finished.id)
  })
})

describe('cleanup API', () => {
  it('previews and applies one project; the other project is untouched; watermark recorded', async () => {
    store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'legacy' }, 'test')
    store.projects.register({ id: 'beta', name: 'Beta', path: null, source: 'legacy' }, 'test')
    const a = done('alpha', 60)
    const b = done('beta', 60)
    mkdirSync(join(config.workspacesDir, a.id), { recursive: true })
    writeFileSync(join(config.workspacesDir, a.id, 'out.txt'), 'x'.repeat(2000))

    const preview = await get('/api/cleanup/preview?project=alpha&olderThan=30d&workspaces=1')
    expect(preview.groups.map((g: { project: string }) => g.project)).toEqual(['alpha'])
    expect(preview.totals).toMatchObject({ tasks: 1, workspaces: 1 })
    expect(preview.totals.workspaceBytes).toBeGreaterThanOrEqual(2000)

    expect((await send('POST', '/api/cleanup/apply', { project: 'alpha' })).status).toBe(400) // no `by`
    expect((await app.request('/api/cleanup/preview?project=nope')).status).toBe(400)
    expect((await app.request('/api/cleanup/preview?olderThan=soon')).status).toBe(400)
    expect((await app.request('/api/cleanup/preview?states=executing')).status).toBe(400)

    const res = await send('POST', '/api/cleanup/apply', { project: 'alpha', olderThan: '30d', workspaces: true, by: 'human:test' })
    expect(res.status).toBe(200)
    const applied: any = await res.json()
    expect(applied.purge.taskIds).toEqual([a.id])
    expect(applied.removedWorkspaces).toHaveLength(1)
    expect(store.getTask(a.id)).toBeUndefined()
    expect(store.getTask(b.id)).toBeDefined()
    expect(store.projects.getSetting(purgedBeforeKey('alpha'))).toBe(applied.preview.cutoff)
    expect(store.projects.getSetting(purgedBeforeKey('beta'))).toBeNull()
  })

  it('retention settings round-trip and the loop applies them with the per-project override winning', async () => {
    store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'legacy' }, 'test')
    store.projects.register({ id: 'beta', name: 'Beta', path: null, source: 'legacy' }, 'test')
    const a = done('alpha', 20)
    const b = done('beta', 20)

    expect((await get('/api/retention')).globalDays).toBeNull()
    expect((await send('PUT', '/api/retention', { days: 0, by: 'human:test' })).status).toBe(400)
    expect((await send('PUT', '/api/retention', { days: 90, by: 'human:test' })).status).toBe(200)
    expect((await send('PUT', '/api/retention', { days: 10, project: 'beta', by: 'human:test' })).status).toBe(200)
    const view = await get('/api/retention')
    expect(view.globalDays).toBe(90)
    expect(view.projects.find((p: { id: string }) => p.id === 'beta')).toMatchObject({ retentionDays: 10, effectiveDays: 10 })
    expect(view.projects.find((p: { id: string }) => p.id === 'alpha')).toMatchObject({ retentionDays: null, effectiveDays: 90 })

    const loop = new RetentionLoop({ store, workspacesDir: config.workspacesDir, dbPath: config.dbPath }, 60_000, () => {})
    const runs = await loop.runOnce()
    await loop.stop()
    expect(runs.find((r) => r.project === 'beta')!.tasks).toBe(1)
    expect(runs.find((r) => r.project === 'alpha')!.tasks).toBe(0)
    expect(store.getTask(a.id)).toBeDefined()
    expect(store.getTask(b.id)).toBeUndefined()
    const after = await get('/api/retention')
    expect(after.projects.find((p: { id: string }) => p.id === 'beta').purgedBefore).toBe(runs.find((r) => r.project === 'beta')!.cutoff)
    expect(after.lastRuns.length).toBeGreaterThan(0)
  })

  it('storage reports database and workspace sizes per project', async () => {
    store.projects.register({ id: 'alpha', name: 'Alpha', path: null, source: 'legacy' }, 'test')
    const t = done('alpha', 1)
    mkdirSync(join(config.workspacesDir, t.id), { recursive: true })
    writeFileSync(join(config.workspacesDir, t.id, 'f'), Buffer.alloc(5000))
    const s = await get('/api/storage')
    expect(s.database.totalBytes).toBeGreaterThan(0)
    expect(s.workspaces.byProject[0]).toMatchObject({ project: 'alpha', name: 'Alpha', count: 1 })
    expect(s.workspaces.byProject[0].bytes).toBeGreaterThanOrEqual(5000)
  })
})
