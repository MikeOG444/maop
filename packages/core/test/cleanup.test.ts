import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyRetention,
  cleanupApply,
  cleanupPreview,
  type CleanupContext,
  purgedBeforeKey,
  retentionView,
  setRetention,
  SETTING,
  Store,
  type Task,
  type TaskSpecInput,
} from '../src/index.ts'
import { ANY_VERSION, fullSpec } from './helpers.ts'

const DAY = 86_400_000
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

let root: string
let store: Store
let ctx: CleanupContext
let ws: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'maop-cleanup-'))
  ws = join(root, 'workspaces')
  mkdirSync(ws, { recursive: true })
  const dbPath = join(root, 'maop.db')
  store = new Store(dbPath)
  ctx = { store, workspacesDir: ws, dbPath }
})

afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

/** A git repository with one commit. */
function makeRepo(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), '# repo\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

function register(id: string, path: string | null = null): void {
  store.projects.register({ id, name: id.toUpperCase(), path, source: path ? 'opened' : 'legacy' }, 'test')
}

function ageTask(id: string, days: number): void {
  store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() - days * DAY).toISOString(), id)
}

/** A task closed as done, aged `days`. */
function doneTask(project: string, days: number, overrides: Partial<TaskSpecInput> = {}): Task {
  const t = store.createTask(fullSpec({ project, ...overrides }), 'orchestrator')
  store.transition(t.id, ['tasked'], 'done', 'orchestrator')
  ageTask(t.id, days)
  return store.getTask(t.id)!
}

/** Record a delivery row directly (the store's own path needs a full claim cycle). */
function insertDelivery(taskId: string, artifact: Record<string, unknown>): string {
  const id = `d_${taskId}_${Math.random().toString(36).slice(2, 8)}`
  store.db
    .prepare(
      `INSERT INTO deliveries(id, task_id, revision, attempt, artifact, created_by, created_at) VALUES(?,?,?,?,?,?,?)`
    )
    .run(id, taskId, 1, 1, JSON.stringify({ summary: 'x', ...artifact }), 'agent:w1', new Date().toISOString())
  return id
}

describe('cleanup: records per project', () => {
  it('previews and applies cleanup to ONE project; the other project is untouched', async () => {
    register('alpha')
    register('beta')
    const a1 = doneTask('alpha', 60)
    const a2 = doneTask('alpha', 45)
    const b1 = doneTask('beta', 60)
    const alphaActive = store.createTask(fullSpec({ project: 'alpha', title: 'still running' }), 'orchestrator')

    const preview = await cleanupPreview(ctx, { project: 'alpha', olderThanMs: 30 * DAY })
    expect(preview.project).toBe('alpha')
    expect(preview.groups.map((g) => g.project)).toEqual(['alpha'])
    const g = preview.groups[0]!
    expect(g.tasks.map((t) => t.id).sort()).toEqual([a1.id, a2.id].sort())
    expect(g.activeTasks).toBe(1)
    expect(g.buckets.find((b) => b.label === '30–90 days')!.tasks).toBe(2)
    expect(preview.storage!.database.totalBytes).toBeGreaterThan(0)
    // the preview deletes nothing
    expect(store.getTask(a1.id)).toBeDefined()

    const res = await cleanupApply(ctx, { project: 'alpha', olderThanMs: 30 * DAY }, 'human:test')
    expect(res.purge!.taskIds.sort()).toEqual([a1.id, a2.id].sort())
    expect(store.getTask(a1.id)).toBeUndefined()
    expect(store.getTask(a2.id)).toBeUndefined()
    expect(store.getTask(alphaActive.id)).toBeDefined()
    // the other project's records are untouched
    expect(store.getTask(b1.id)).toBeDefined()
    // watermark: alpha's records before the cutoff may be gone; beta's are complete
    expect(store.projects.getSetting(purgedBeforeKey('alpha'))).toBe(res.preview.cutoff)
    expect(store.projects.getSetting(purgedBeforeKey('beta'))).toBeNull()
    const ev = store.listEvents({ limit: 1000 }).filter((e) => e.type === 'cleanup')
    expect(ev).toHaveLength(1)
    expect(ev[0]!.data).toMatchObject({ project: 'alpha', tasks: 2, trigger: 'manual' })
  })

  it('an unknown project is a clean input error', async () => {
    await expect(cleanupPreview(ctx, { project: 'nope' })).rejects.toThrow(/unknown project/)
  })

  it('keeps unresolved decisions and deliveries linked by a retained result', async () => {
    register('alpha')
    // a pending decision rescues an old finished task
    const withDecision = doneTask('alpha', 60, { title: 'decided later' })
    store.createDecision({ taskId: withDecision.id, title: 'ship it?', requestedBy: 'agent:w1' })
    // a retained (recent) parent result links an old child's exact delivery
    const parent = doneTask('alpha', 1, { title: 'parent' })
    const child = doneTask('alpha', 60, { title: 'child', parentId: parent.id })
    const childDelivery = insertDelivery(child.id, { kind: 'text', content: 'child output' })
    insertDelivery(parent.id, {
      kind: 'text',
      links: [{ taskId: child.id, title: 'child', deliveryId: childDelivery, verificationId: 'v1', revision: 1, attempt: 1, summary: 's', href: `/api/deliveries/${childDelivery}` }],
    })
    // an unrelated task linking (not a child) is protected the same way
    const loose = doneTask('alpha', 60, { title: 'linked elsewhere' })
    const looseDelivery = insertDelivery(loose.id, { kind: 'text', content: 'loose output' })
    const keeper = doneTask('alpha', 1, { title: 'keeper' })
    insertDelivery(keeper.id, {
      kind: 'text',
      links: [{ taskId: loose.id, title: 'loose', deliveryId: looseDelivery, verificationId: 'v2', revision: 1, attempt: 1, summary: 's', href: `/api/deliveries/${looseDelivery}` }],
    })
    const plain = doneTask('alpha', 60, { title: 'plain' })

    const preview = await cleanupPreview(ctx, { project: 'alpha', olderThanMs: 30 * DAY })
    const g = preview.groups[0]!
    expect(g.tasks.map((t) => t.id)).toEqual([plain.id])
    const reasons = Object.fromEntries(g.skipped.map((s) => [s.id, s.reason]))
    expect(reasons[withDecision.id]).toBe('pending decision')
    expect(reasons[child.id]).toMatch(/delivery linked by the result of surviving task/)
    expect(reasons[loose.id]).toContain(keeper.id)

    await cleanupApply(ctx, { project: 'alpha', olderThanMs: 30 * DAY })
    expect(store.getTask(plain.id)).toBeUndefined()
    for (const id of [withDecision.id, child.id, loose.id, parent.id, keeper.id]) expect(store.getTask(id)).toBeDefined()
    expect(store.getDelivery(childDelivery)).toBeDefined()
    expect(store.listDecisions({ status: 'pending' })).toHaveLength(1)
  })

  it('purge without a project advances the watermark of every project it deleted from', () => {
    register('alpha')
    register('beta')
    doneTask('alpha', 60)
    doneTask('beta', 60)
    const before = new Date(Date.now() - 30 * DAY).toISOString()
    store.purge({ before })
    expect(store.projects.getSetting(purgedBeforeKey('alpha'))).toBe(before)
    expect(store.projects.getSetting(purgedBeforeKey('beta'))).toBe(before)
    // an earlier cutoff never moves the watermark back
    doneTask('alpha', 90)
    store.purge({ before: new Date(Date.now() - 60 * DAY).toISOString() })
    expect(store.projects.getSetting(purgedBeforeKey('alpha'))).toBe(before)
  })
})

describe('cleanup: workspaces', () => {
  /**
   * A done task whose execution workspace is a clone of the project repo
   * with one commit on the task branch that exists nowhere else.
   */
  function taskWithUniqueCommit(repo: string, days = 60): { task: Task; dir: string; sha: string } {
    const task = doneTask('alpha', days)
    const dir = join(ws, task.id)
    git(root, 'clone', '-q', repo, dir)
    git(dir, 'checkout', '-q', '-b', `task/${task.id}`)
    writeFileSync(join(dir, 'work.txt'), 'the work\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'work')
    const sha = git(dir, 'rev-parse', 'HEAD')
    insertDelivery(task.id, { kind: 'git', repo, branch: `task/${task.id}`, commit: sha })
    ageTask(task.id, days)
    return { task, dir, sha }
  }

  it('protects a workspace holding the only copy of a delivery commit until the hub has it', async () => {
    const repo = makeRepo('alpha-repo')
    register('alpha', repo)
    const { task, dir, sha } = taskWithUniqueCommit(repo)
    // the record is retained (recent parent link would be extra; keep simple: records off)
    const p1 = await cleanupPreview(ctx, { project: 'alpha', olderThanMs: 30 * DAY, workspaces: true, records: false })
    const w1 = p1.groups[0]!.workspaces.find((w) => w.name === task.id)!
    expect(w1.reclaimable).toBe(false)
    expect(w1.reason).toMatch(/only copy of commit/)
    expect(w1.uniqueCommits!.map((c) => c.sha)).toContain(sha)
    const a1 = await cleanupApply(ctx, { project: 'alpha', olderThanMs: 30 * DAY, workspaces: true, records: false })
    expect(a1.removedWorkspaces).toEqual([])
    expect(existsSync(dir)).toBe(true)

    // Phase 2's hub: a bare repository under _hub. Once the commit is there, it is reclaimable.
    const hub = join(ws, '_hub', 'alpha.git')
    mkdirSync(join(ws, '_hub'), { recursive: true })
    git(root, 'init', '-q', '--bare', hub)
    git(dir, 'push', '-q', hub, `task/${task.id}`)
    const p2 = await cleanupPreview(ctx, { project: 'alpha', olderThanMs: 30 * DAY, workspaces: true })
    const w2 = p2.groups[0]!.workspaces.find((w) => w.name === task.id)!
    expect(w2.reclaimable).toBe(true)
    expect(w2.bytes).toBeGreaterThan(0)
    // the hub itself is never a candidate
    expect(p2.groups.flatMap((g) => g.workspaces).some((w) => w.path.includes('_hub'))).toBe(false)
    const a2 = await cleanupApply(ctx, { project: 'alpha', olderThanMs: 30 * DAY, workspaces: true })
    expect(a2.removedWorkspaces.map((w) => w.path)).toEqual([dir])
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(hub)).toBe(true)
    expect(existsSync(join(repo, 'README.md'))).toBe(true)
    expect(store.getTask(task.id)).toBeUndefined()
  })

  it('a workspace becomes reclaimable once the commit is in the project repository', async () => {
    const repo = makeRepo('alpha-repo')
    register('alpha', repo)
    const { task, dir } = taskWithUniqueCommit(repo)
    expect((await cleanupPreview(ctx, { project: 'alpha', workspaces: true })).groups[0]!.workspaces[0]!.reclaimable).toBe(false)
    git(repo, 'fetch', '-q', dir, `task/${task.id}:refs/heads/maop/result`)
    const p = await cleanupPreview(ctx, { project: 'alpha', workspaces: true })
    expect(p.groups[0]!.workspaces[0]!.reclaimable).toBe(true)
  })

  it('never touches active work, recent work, the hub, dot dirs, symlinks or a project checkout', async () => {
    const repo = makeRepo('alpha-repo')
    register('alpha', repo)
    // a project whose checkout lives inside the workspaces dir
    const inside = join(ws, 'my-checkout')
    git(root, 'init', '-q', inside)
    register('inner', inside)
    const active = store.createTask(fullSpec({ project: 'alpha', title: 'running' }), 'orchestrator')
    mkdirSync(join(ws, active.id, '.maop'), { recursive: true })
    const recent = doneTask('alpha', 1)
    mkdirSync(join(ws, recent.id), { recursive: true })
    const old = doneTask('alpha', 60)
    mkdirSync(join(ws, old.id, '.maop'), { recursive: true }) // no-repo scope: a plain directory
    mkdirSync(join(ws, `${old.id}.verify`, '.git'), { recursive: true }) // a broken half-clone
    mkdirSync(join(ws, '_hub', 'x.git'), { recursive: true })
    mkdirSync(join(ws, '.trash'), { recursive: true })
    execFileSync('ln', ['-s', repo, join(ws, 'linked')])

    const p = await cleanupPreview(ctx, { workspaces: true, olderThanMs: 30 * DAY })
    const all = p.groups.flatMap((g) => g.workspaces)
    const by = Object.fromEntries(all.map((w) => [w.name, w]))
    expect(Object.keys(by).sort()).toEqual([active.id, recent.id, old.id, `${old.id}.verify`, 'my-checkout'].sort())
    expect(by[active.id]!.reason).toMatch(/active work/)
    expect(by[recent.id]!.reason).toMatch(/after the cutoff/)
    expect(by['my-checkout']!.reason).toMatch(/checkout of project inner/)
    expect(by[old.id]!.reclaimable).toBe(true)
    expect(by[`${old.id}.verify`]!.reclaimable).toBe(true)

    const res = await cleanupApply(ctx, { workspaces: true, olderThanMs: 30 * DAY })
    expect(res.removedWorkspaces.map((w) => w.path).sort()).toEqual([join(ws, old.id), join(ws, `${old.id}.verify`)].sort())
    for (const keep of [active.id, recent.id, 'my-checkout', '_hub', '.trash', 'linked']) expect(existsSync(join(ws, keep))).toBe(true)
    expect(existsSync(join(repo, 'README.md'))).toBe(true)
  })

  it('reports workspace sizes per project and the database size', async () => {
    register('alpha')
    const t = doneTask('alpha', 60)
    mkdirSync(join(ws, t.id), { recursive: true })
    writeFileSync(join(ws, t.id, 'big.bin'), Buffer.alloc(4096))
    const p = await cleanupPreview(ctx, {})
    const row = p.storage!.workspaces.byProject.find((r) => r.project === 'alpha')!
    expect(row.bytes).toBeGreaterThanOrEqual(4096)
    expect(p.storage!.database.bytes).toBeGreaterThan(0)
  })
})

describe('cleanup: stale workers', () => {
  it('lists offline workers past the age and removes them; a worker holding a claim stays', async () => {
    const old = new Date(Date.now() - 10 * DAY).toISOString()
    store.upsertWorker({ id: 'agent:gone', name: 'gone', roles: ['implementer'], runner: 'mock' })
    store.upsertWorker({ id: 'agent:fresh', name: 'fresh', roles: ['implementer'], runner: 'mock' })
    store.upsertWorker({ id: 'agent:busy', name: 'busy', roles: ['implementer'], runner: 'mock' })
    store.upsertWorker({ id: 'agent:online', name: 'online', roles: ['implementer'], runner: 'mock' })
    // busy holds an active claim
    const t = store.createTask(fullSpec(), 'orchestrator')
    store.transition(t.id, ['tasked'], 'ready', 'orchestrator')
    expect(store.claimNext({ agentId: 'agent:busy', roles: ['implementer'], roleVersions: ANY_VERSION })).not.toBeNull()
    for (const id of ['agent:gone', 'agent:fresh', 'agent:busy']) store.markWorkerOffline(id)
    store.db.prepare(`UPDATE workers SET heartbeat_at = ? WHERE id IN ('agent:gone','agent:busy','agent:online')`).run(old)

    const p = await cleanupPreview(ctx, { records: false, workers: true, staleWorkerAgeMs: 7 * DAY })
    expect(p.workers.map((w) => [w.id, w.removable]).sort()).toEqual([
      ['agent:busy', false],
      ['agent:gone', true],
    ])
    expect(p.workers.find((w) => w.id === 'agent:busy')!.reason).toBe('holds an active claim')
    const res = await cleanupApply(ctx, { records: false, workers: true, staleWorkerAgeMs: 7 * DAY })
    expect(res.removedWorkers).toEqual(['agent:gone'])
    expect(store.listWorkers().map((w) => w.id).sort()).toEqual(['agent:busy', 'agent:fresh', 'agent:online'])
  })
})

describe('retention', () => {
  it('auto-apply honors the per-project override over the global default and records purgedBefore', async () => {
    register('alpha')
    register('beta')
    register('gamma')
    const a = doneTask('alpha', 40)
    const b = doneTask('beta', 40)
    const c = doneTask('gamma', 40)
    store.projects.archive('gamma', 'test') // archived projects follow their own setting

    // nothing configured: retention never auto-applies
    expect(await applyRetention(ctx)).toEqual([])
    expect(store.getTask(a.id)).toBeDefined()

    setRetention(store, { days: 30 }, 'human:test')
    setRetention(store, { days: 365, project: 'beta' }, 'human:test')
    const view = retentionView(store)
    expect(view.globalDays).toBe(30)
    expect(view.projects.find((p) => p.id === 'beta')!.effectiveDays).toBe(365)
    expect(store.projects.getSetting(SETTING.RETENTION_DAYS)).toBe('30')

    const runs = await applyRetention(ctx)
    expect(runs.map((r) => [r.project, r.days, r.tasks])).toEqual([
      ['alpha', 30, 1],
      ['beta', 365, 0],
      ['gamma', 30, 1],
    ])
    expect(store.getTask(a.id)).toBeUndefined()
    expect(store.getTask(b.id)).toBeDefined()
    expect(store.getTask(c.id)).toBeUndefined()
    const alphaRun = runs.find((r) => r.project === 'alpha')!
    expect(store.projects.getSetting(purgedBeforeKey('alpha'))).toBe(alphaRun.cutoff)
    expect(store.projects.getSetting(purgedBeforeKey('gamma'))).toBe(alphaRun.cutoff)
    expect(store.projects.getSetting(purgedBeforeKey('beta'))).toBeNull()
    expect(retentionView(store).projects.find((p) => p.id === 'alpha')!.purgedBefore).toBe(alphaRun.cutoff)
    const evs = store.listEvents({ limit: 1000 }).filter((e) => e.type === 'cleanup')
    expect(evs.every((e) => (e.data as { trigger: string }).trigger === 'retention')).toBe(true)

    // turning the global default off leaves only explicit overrides
    setRetention(store, { days: null }, 'human:test')
    expect(retentionView(store).projects.filter((p) => p.effectiveDays !== null).map((p) => p.id)).toEqual(['beta'])
    expect(() => setRetention(store, { days: 0 }, 'human:test')).toThrow(/positive whole number/)
  })
})
