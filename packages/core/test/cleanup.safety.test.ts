/**
 * Cleanup never loses work: a workspace is reclaimable only when every
 * commit it holds is reachable (not merely present) in the project repo or
 * hub — tags, stash, reflog included — and it has no uncommitted changes;
 * integration checkouts are protected like their task; a stranger's folder in
 * the workspaces dir is not ours; published results are kept by default.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyRetention, cleanupApply, cleanupPreview, setRetention, type CleanupContext, Store, type Task, type TaskSpecInput } from '../src/index.ts'
import { fullSpec } from './helpers.ts'

const DAY = 86_400_000
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let root: string
let ws: string
let store: Store
let ctx: CleanupContext
let repo: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'maop-clsafe-'))
  ws = join(root, 'workspaces')
  mkdirSync(ws, { recursive: true })
  store = new Store(join(root, 'maop.db'))
  ctx = { store, workspacesDir: ws, dbPath: join(root, 'maop.db') }
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a'), 'a')
  git(repo, 'add', 'a')
  git(repo, 'commit', '-qm', 'base')
  store.projects.register({ id: 'p', name: 'P', path: repo, source: 'opened' }, 'test')
})
afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

const old = new Date(Date.now() - 40 * DAY)
/** An orphan workspace (no task record) cloned from the project repo, aged 40 days. */
function orphan(name: string, f: (d: string) => void): string {
  const d = join(ws, name)
  git(root, 'clone', '-q', repo, d)
  f(d)
  utimesSync(d, old, old)
  return d
}

function makeHub(): string {
  const hub = join(ws, '_hub', 'p.git')
  mkdirSync(join(ws, '_hub'), { recursive: true })
  git(root, 'init', '-q', '--bare', hub)
  return hub
}

const opts = { project: 'p', workspaces: true, records: false, olderThanMs: DAY }

function lostWorkCases(): Record<string, string> {
  return {
    stash: orphan('orphan-stash', (d) => {
      writeFileSync(join(d, 'a'), 'precious')
      git(d, 'stash', '-q')
    }),
    tag: orphan('orphan-tag', (d) => {
      writeFileSync(join(d, 'b'), 'precious')
      git(d, 'add', 'b')
      git(d, 'commit', '-qm', 'x')
      git(d, 'tag', 'keep')
      git(d, 'reset', '-q', '--hard', 'HEAD~1')
    }),
    // the commit is in the project repo only as an unreachable object (its branch was deleted)
    unreachable: orphan('orphan-unreach', (d) => {
      writeFileSync(join(d, 'c'), 'w')
      git(d, 'add', 'c')
      git(d, 'commit', '-qm', 'y')
      git(d, 'push', '-q', 'origin', 'HEAD:refs/heads/tmp')
      git(repo, 'branch', '-q', '-D', 'tmp')
      git(d, 'reset', '-q', '--hard', 'HEAD~1')
      git(d, 'update-ref', '-d', 'refs/remotes/origin/tmp')
    }),
    reflog: orphan('orphan-reflog', (d) => {
      writeFileSync(join(d, 'e'), 'w')
      git(d, 'add', 'e')
      git(d, 'commit', '-qm', 'z')
      git(d, 'reset', '-q', '--hard', 'HEAD~1')
    }),
    dirty: orphan('orphan-dirty', (d) => writeFileSync(join(d, 'd'), 'unsaved work')),
  }
}

describe('cleanup: commits must be reachable somewhere safe', () => {
  it('keeps workspaces whose only copy of a commit is on a tag, the stash, the reflog, or an unreachable object; and dirty ones', async () => {
    const cases = lostWorkCases()
    const clean = orphan('orphan-clean', () => {})
    const pv = await cleanupPreview(ctx, opts)
    const by = Object.fromEntries(pv.groups.flatMap((g) => g.workspaces).map((w) => [w.path, w]))
    for (const [kind, path] of Object.entries(cases)) {
      expect(by[path]!.reclaimable, kind).toBe(false)
      expect(by[path]!.reason, kind).toMatch(kind === 'dirty' ? /uncommitted change/ : /holds commits not saved elsewhere/)
    }
    expect(by[clean]!.reclaimable).toBe(true)
    const res = await cleanupApply(ctx, opts, 'human:t')
    expect(res.removedWorkspaces.map((w) => w.path)).toEqual([clean])
    for (const path of Object.values(cases)) expect(existsSync(path)).toBe(true)
  })

  it('with a hub, saves the unsaved commits there under refs/maop/rescue/… before removing; dirty work stays', async () => {
    const hub = makeHub()
    const cases = lostWorkCases()
    const tagSha = git(cases.tag!, 'rev-parse', 'keep')
    const pv = await cleanupPreview(ctx, opts)
    const by = Object.fromEntries(pv.groups.flatMap((g) => g.workspaces).map((w) => [w.path, w]))
    expect(by[cases.tag!]!.reclaimable).toBe(true)
    expect(by[cases.tag!]!.rescue!.map((t) => t.sha)).toContain(tagSha)
    expect(by[cases.dirty!]!.reclaimable).toBe(false)

    const res = await cleanupApply(ctx, opts, 'human:t')
    const removed = res.removedWorkspaces.map((w) => w.path).sort()
    expect(removed).toEqual([cases.stash!, cases.tag!, cases.unreachable!, cases.reflog!].sort())
    expect(existsSync(cases.dirty!)).toBe(true)
    // every rescued commit is reachable in the hub now
    const rescued = git(root, '--git-dir', hub, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/maop/rescue')
    expect(rescued).toContain(`${tagSha} refs/maop/rescue/orphan-tag/`)
    expect(res.rescued.find((r) => r.path === cases.tag)!.refs.length).toBeGreaterThan(0)
    // a second rescue never overwrites the first
    expect(rescued.split('\n').filter((l) => l.includes('refs/maop/rescue/orphan-tag/0'))).toHaveLength(1)
  })
})

function doneTask(overrides: Partial<TaskSpecInput> = {}, state: 'done' | 'tasked' = 'done', days = 60): Task {
  const t = store.createTask(fullSpec({ project: 'p', ...overrides }), 'orchestrator')
  if (state === 'done') store.transition(t.id, ['tasked'], 'done', 'orchestrator')
  store.db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() - days * DAY).toISOString(), t.id)
  return store.getTask(t.id)!
}

describe('cleanup: what counts as a MAOP workspace', () => {
  it('an integration checkout is protected while its parent task is active', async () => {
    const parent = doneTask({ title: 'parent' }, 'tasked')
    const dir = join(ws, `${parent.id}.integrate`)
    git(root, 'clone', '-q', repo, dir)
    utimesSync(dir, old, old)
    const pv = await cleanupPreview(ctx, { ...opts, olderThanMs: DAY })
    const w = pv.groups.flatMap((g) => g.workspaces).find((x) => x.path === dir)!
    expect(w).toMatchObject({ taskId: parent.id, kind: 'integrate', reclaimable: false })
    expect(w.reason).toMatch(/active work/)
  })

  it('a non-empty folder with no task and no repository is not ours to remove; an empty one is', async () => {
    const mine = join(ws, 'my-notes')
    mkdirSync(mine)
    writeFileSync(join(mine, 'todo.txt'), 'owner stuff')
    const empty = join(ws, 'leftover')
    mkdirSync(empty)
    utimesSync(mine, old, old)
    utimesSync(empty, old, old)
    const pv = await cleanupPreview(ctx, { workspaces: true, records: false, olderThanMs: DAY })
    const by = Object.fromEntries(pv.groups.flatMap((g) => g.workspaces).map((w) => [w.name, w]))
    expect(by['my-notes']!.reclaimable).toBe(false)
    expect(by['my-notes']!.reason).toMatch(/not a MAOP workspace/)
    expect(by['leftover']!.reclaimable).toBe(true)
    await cleanupApply(ctx, { workspaces: true, records: false, olderThanMs: DAY })
    expect(existsSync(join(mine, 'todo.txt'))).toBe(true)
  })
})

describe('cleanup: published results', () => {
  function publishedTree(): { rootTask: Task; child: Task } {
    const rootTask = doneTask({ title: 'Shipped PRD' })
    const child = doneTask({ title: 'part', parentId: rootTask.id })
    const now = new Date().toISOString()
    store.db
      .prepare(
        `INSERT INTO external_actions(id, task_id, idempotency_key, kind, payload, status, result, created_at, updated_at)
         VALUES(?,?,?,?,?,'succeeded',?,?,?)`
      )
      .run('x1', rootTask.id, `publish:${rootTask.id}`, 'maop.publish', JSON.stringify({ branch: 'maop/shipped-prd-abc123' }), JSON.stringify({ branch: 'maop/shipped-prd-abc123', commit: 'f'.repeat(40) }), now, now)
    return { rootTask, child }
  }

  it('keeps a published PRD tree by default, with the reason; --include-published lists what is forgotten', async () => {
    const { rootTask, child } = publishedTree()
    const plain = doneTask({ title: 'unpublished' })
    const pv = await cleanupPreview(ctx, { project: 'p', olderThanMs: 30 * DAY })
    const g = pv.groups[0]!
    expect(g.tasks.map((t) => t.id)).toEqual([plain.id])
    const reasons = Object.fromEntries(g.skipped.map((s) => [s.id, s.reason]))
    expect(reasons[rootTask.id]).toBe('published result — pass --include-published to forget it')
    expect(reasons[child.id]).toBe('published result — pass --include-published to forget it')
    expect(g.publishedForgotten).toEqual([])
    await cleanupApply(ctx, { project: 'p', olderThanMs: 30 * DAY })
    expect(store.getTask(rootTask.id)).toBeDefined()
    expect(store.getTask(child.id)).toBeDefined()

    const pv2 = await cleanupPreview(ctx, { project: 'p', olderThanMs: 30 * DAY, includePublished: true })
    expect(pv2.include.published).toBe(true)
    expect(pv2.groups[0]!.publishedForgotten).toEqual([{ id: rootTask.id, title: 'Shipped PRD', branch: 'maop/shipped-prd-abc123' }])
    await cleanupApply(ctx, { project: 'p', olderThanMs: 30 * DAY, includePublished: true })
    expect(store.getTask(rootTask.id)).toBeUndefined()
  })

  it('retention keeps published results unless its includePublished flag is set', async () => {
    const { rootTask } = publishedTree()
    setRetention(store, { days: 30 }, 'human:t')
    await applyRetention(ctx)
    expect(store.getTask(rootTask.id)).toBeDefined()
    expect(setRetention(store, { includePublished: true }, 'human:t').includePublished).toBe(true)
    await applyRetention(ctx)
    expect(store.getTask(rootTask.id)).toBeUndefined()
  })
})
