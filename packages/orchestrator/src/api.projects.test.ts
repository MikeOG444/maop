// /api/projects*, /api/settings, intake + release, and the ?project= list
// filter — the dashboard's side of the rules the CLI calls. Real temporary Git
// repositories; a temporary state directory.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, type MaopConfig } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import type { Hono } from 'hono'
import { createApp } from './api.ts'

let dir: string
let store: Store
let config: MaopConfig
let app: Hono
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(name: string): string {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], path)
  return realpathSync(path)
}

const send = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
}
const get = (path: string) => send('GET', path)

const PRD = '# Greeting\n\n## Scope\n\nhello.txt only.\n\n## Acceptance criteria\n\n- hello.txt says hello\n'

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-api-projects-')))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  store = new Store(':memory:')
  config = { ...MaopConfigSchema.parse({ project: 'default' }), root: dir, dbPath: join(dir, '.maop', 'maop.db'), workspacesDir: join(dir, '.maop', 'workspaces') }
  app = createApp({ config, store, catalog: loadCatalog(join(dir, 'catalog')) })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('projects', () => {
  it('lists the configured project on first run, with no Projects folder and a suggestion', async () => {
    const r = await get('/api/projects')
    expect(r.status).toBe(200)
    expect(r.body.projectsFolder).toBeNull()
    expect(r.body.suggestedProjectsFolder).toBe('~/Projects')
    expect(r.body.projects).toEqual([expect.objectContaining({ id: 'default', path: null, health: 'no-repo', unfinished: 0, prds: 0 })])
  })

  it('previews without side effects, then sets up the same way the CLI does; collisions suggest a free path', async () => {
    const pre = await send('POST', '/api/projects/preview', { mode: 'create', name: 'Idea' })
    expect(pre.body.ok).toBe(false)
    expect(pre.body.problems[0]).toMatchObject({ code: 'no-projects-folder', hint: expect.stringMatching(/Projects folder/) })

    const folder = join(dir, 'Projects')
    expect((await send('PUT', '/api/settings', { projectsFolder: folder, by: 'mike' })).body.projectsFolder).toBe(folder)
    const ok = await send('POST', '/api/projects/preview', { mode: 'create', name: 'Idea' })
    expect(ok.body).toMatchObject({ ok: true, path: join(folder, 'idea'), pathSource: 'projects-folder' })
    expect(existsSync(join(folder, 'idea'))).toBe(false)

    const made = await send('POST', '/api/projects', { mode: 'create', name: 'Idea', by: 'mike' })
    expect(made.status).toBe(201)
    expect(made.body.project).toMatchObject({ id: 'idea', health: 'ok', repo: expect.objectContaining({ branch: 'main' }) })

    // clone that repository into the occupied folder: refused, never overwritten, a free sibling offered
    const src = join(folder, 'idea')
    const clash = await send('POST', '/api/projects/preview', { mode: 'clone', url: src, path: src })
    expect(clash.body.ok).toBe(false)
    expect(clash.body.suggestion.path).toBe(join(folder, 'idea-2'))
    const refused = await send('POST', '/api/projects', { mode: 'clone', url: src, path: src, by: 'mike' })
    expect(refused.status).toBe(422)
    expect(refused.body.problems.length).toBeGreaterThan(0)
    const cloned = await send('POST', '/api/projects', { mode: 'clone', url: src, path: clash.body.suggestion.path, by: 'mike' })
    expect(cloned.status).toBe(201)

    const open = await send('POST', '/api/projects', { mode: 'open', path: makeRepo('mine'), name: 'Mine', by: 'mike' })
    expect(open.status).toBe(201)
    expect((await get('/api/projects')).body.projects.map((p: { id: string }) => p.id).sort()).toEqual(['default', 'idea', 'idea-2', 'mine'])
  })

  it('validates input with zod and reports problems as JSON', async () => {
    const bad = await send('POST', '/api/projects', { mode: 'teleport', by: 'mike' })
    expect(bad.status).toBe(400)
    expect(bad.body.problems[0].message).toMatch(/mode/)
    expect((await send('POST', '/api/projects', { mode: 'open', path: '/x' })).body.error).toMatch(/by/)
    expect((await send('PATCH', '/api/projects/default', { by: 'mike' })).status).toBe(400)
    expect((await get('/api/projects/nope')).status).toBe(404)
  })

  it('PATCH renames, relinks (dry run first, same checks as open) and sets retention', async () => {
    const repo = makeRepo('repo')
    const dry = await send('PATCH', '/api/projects/default', { path: repo, dryRun: true, by: 'mike' })
    expect(dry.body.preview).toMatchObject({ ok: true, path: repo })
    expect(store.projects.get('default')!.path).toBeNull()
    const missing = await send('PATCH', '/api/projects/default', { path: join(dir, 'nowhere'), by: 'mike' })
    expect(missing.status).toBe(422)
    expect(missing.body.problems[0].code).toBe('path-not-found')
    const done = await send('PATCH', '/api/projects/default', { path: repo, name: 'Main', retentionDays: 30, by: 'mike' })
    expect(done.status).toBe(200)
    expect(done.body.project).toMatchObject({ id: 'default', name: 'Main', path: repo, retentionDays: 30, health: 'ok' })
  })

  it('archive is refused while work is unfinished, with the reason; then archives, clears the default, and unarchives', async () => {
    const t = store.createTask({ title: 'open', project: 'default' })
    await send('PUT', '/api/settings', { defaultProject: 'default', by: 'mike' })
    const refused = await send('POST', '/api/projects/default/archive', { by: 'mike' })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatch(/1 unfinished task/)
    expect(refused.body.problems[0].hint).toMatch(/finish or cancel/)
    store.cancelTask(t.id, 'human:mike', 'done')
    expect((await send('POST', '/api/projects/default/archive', { by: 'mike' })).body.project.status).toBe('archived')
    expect((await get('/api/settings')).body.defaultProject).toBeNull()
    expect((await get('/api/projects')).body.projects).toEqual([])
    expect((await get('/api/projects?all=1')).body.projects[0].status).toBe('archived')
    expect((await send('PUT', '/api/settings', { defaultProject: 'default', by: 'mike' })).status).toBe(422)
    expect((await send('POST', '/api/projects/default/unarchive', { by: 'mike' })).body.project.status).toBe('active')
  })
})

describe('intake and release', () => {
  it('shows the release target, then a released PRD pins baseBranch/baseCommit on the root task', async () => {
    const repo = makeRepo('app')
    await send('POST', '/api/projects', { mode: 'open', path: repo, by: 'mike' })
    writeFileSync(join(repo, 'wip.txt'), 'uncommitted')
    const head = git(['rev-parse', 'HEAD'], repo)
    const target = await get('/api/release-target?project=app')
    expect(target.body).toMatchObject({ ok: true, mode: 'repo', base: { branch: 'main', commit: head }, dirtyCount: 1 })
    expect(target.body.notice).toMatch(/not visible to them/)

    const pre = await send('POST', '/api/intake/preview', { markdown: PRD, project: 'app' })
    expect(pre.body.draft.title).toBe('Greeting')
    expect(pre.body.draft.gaps.map((g: { field: string }) => g.field).sort()).toEqual(['outcome', 'owner'])

    const gaps = await send('POST', '/api/intake', { markdown: PRD, project: 'app', release: true, by: 'mike' })
    expect(gaps.status).toBe(422)
    expect(gaps.body.problems[0].code).toBe('gaps')

    const rel = await send('POST', '/api/intake', { markdown: PRD, fileName: 'greeting.md', project: 'app', outcome: 'hello exists', owner: 'mike', release: true, by: 'mike' })
    expect(rel.status).toBe(201)
    expect(rel.body.released).toBe(true)
    const root = store.getTask(rel.body.task.id)!
    expect(root.state).toBe('tasked')
    expect(root.owner).toBe('human:mike')
    expect(root.scope).toMatchObject({ repo, baseBranch: 'main', baseCommit: head })
    expect(store.listEvents({ taskId: root.id }).find((e) => e.type === EVENT.TASK_CREATED)!.data['release']).toMatchObject({ baseCommit: head })
    expect((await get('/api/projects/app')).body).toMatchObject({ prds: 1, unfinished: 1 })
  })

  it('a draft is saved with its project and no base; Release shows the target first, then pins the base at release time', async () => {
    const repo = makeRepo('app')
    await send('POST', '/api/projects', { mode: 'open', path: repo, by: 'mike' })
    await send('PUT', '/api/settings', { defaultProject: 'app', by: 'mike' })
    const saved = await send('POST', '/api/intake', { markdown: PRD, outcome: 'o', owner: 'mike', by: 'mike' })
    expect(saved.status).toBe(201)
    expect(saved.body.released).toBe(false)
    const id = saved.body.task.id as string
    expect(store.getTask(id)!).toMatchObject({ state: 'intake', project: 'app' })
    expect(store.getTask(id)!.scope['baseCommit']).toBeUndefined()

    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'later'], repo)
    const later = git(['rev-parse', 'HEAD'], repo)
    const shown = await get(`/api/tasks/${id}/release`)
    expect(shown.body).toMatchObject({ ok: true, target: { base: { commit: later } } })
    const rel = await send('POST', `/api/tasks/${id}/release`, { by: 'mike' })
    expect(rel.status).toBe(200)
    expect(store.getTask(id)!).toMatchObject({ state: 'tasked', scope: expect.objectContaining({ baseBranch: 'main', baseCommit: later }) })
    expect((await send('POST', `/api/tasks/${id}/release`, { by: 'mike' })).status).toBe(422) // no longer a draft
  })

  it('a project whose repository is missing, or that is archived, is not releasable — with a hint', async () => {
    const repo = makeRepo('app')
    await send('POST', '/api/projects', { mode: 'open', path: repo, by: 'mike' })
    const saved = await send('POST', '/api/intake', { markdown: PRD, project: 'app', outcome: 'o', owner: 'mike', by: 'mike' })
    rmSync(repo, { recursive: true, force: true })
    const shown = await get(`/api/tasks/${saved.body.task.id}/release`)
    expect(shown.body.ok).toBe(false)
    expect(shown.body.problems[0]).toMatchObject({ code: 'repo-missing', hint: expect.stringMatching(/Relink/) })
    expect((await send('POST', `/api/tasks/${saved.body.task.id}/release`, { by: 'mike' })).status).toBe(422)

    store.projects.register({ id: 'old', name: 'Old', path: null, source: 'created' }, 'human:t')
    store.projects.archive('old', 'human:t')
    const archived = await send('POST', '/api/intake', { markdown: PRD, project: 'old', outcome: 'o', owner: 'mike', release: true, by: 'mike' })
    expect(archived.status).toBe(422)
    expect(archived.body.problems[0]).toMatchObject({ code: 'archived', hint: expect.stringMatching(/unarchive/i) })
    const unknown = await send('POST', '/api/intake', { markdown: PRD, project: 'nope', by: 'mike' })
    expect(unknown.body.problems[0]).toMatchObject({ code: 'unknown-project', hint: expect.stringMatching(/app/) })
  })
})

describe('?project= list filter', () => {
  it('narrows the board, tasks, PRDs and needs-you to one project; empty means all', async () => {
    store.projects.register({ id: 'other', name: 'Other', path: null, source: 'created' }, 'human:t')
    const a = await send('POST', '/api/intake', { markdown: PRD, project: 'default', by: 'mike' })
    const b = await send('POST', '/api/intake', { markdown: PRD, project: 'other', by: 'mike' })
    store.createDecision({ taskId: b.body.task.id, title: 'ok?', requestedBy: 'agent:x' })
    store.createDecision({ taskId: a.body.task.id, title: 'fine?', requestedBy: 'agent:x' })
    const ids = (r: { body: unknown }) => (r.body as { id: string }[]).map((x) => x.id)
    expect(ids(await get('/api/prds?project=other'))).toEqual([b.body.task.id])
    expect(ids(await get('/api/prds?project='))).toHaveLength(2)
    expect(ids(await get('/api/tasks?project=default'))).toEqual([a.body.task.id])
    const board = await get('/api/board?project=other')
    expect(board.body.tasks.map((t: { id: string }) => t.id)).toEqual([b.body.task.id])
    expect(board.body.prds.map((t: { id: string }) => t.id)).toEqual([b.body.task.id])
    const attention = (await get('/api/attention?project=default')).body as { title: string }[]
    expect(attention.map((i) => i.title)).toEqual(['fine?'])
    expect(((await get('/api/attention')).body as unknown[]).length).toBe(2)
    expect(board.body.needsYou.map((i: { title: string }) => i.title)).toEqual(['ok?'])
  })
})
