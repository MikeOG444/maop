// The hub never loses a commit: a workspace that is a clone of something
// other than the hub is re-pointed (its commits saved into the hub) rather
// than deleted; an integration checkout's commits are saved before it is
// rebuilt; and a result is never merged into a branch the owner is rebasing,
// bisecting or merging.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, type IntegrationPlan, type Project, type Task } from '@maop/core'
import { ensureHub, integrate, integrationDir, mergeResult, prepareProjectWorkspace } from '../src/hub.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const has = (cwd: string, sha: string) => {
  try {
    git(cwd, 'cat-file', '-e', `${sha}^{commit}`)
    return true
  } catch {
    return false
  }
}

let dir: string
let repo: string
let ws: string
let store: Store
let project: Project

function commit(cwd: string, file: string, content: string, msg: string): string {
  writeFileSync(join(cwd, file), content)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-qm', msg)
  return git(cwd, 'rev-parse', 'HEAD')
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-hubsafe-')))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  commit(repo, 'a', '1\n', 'base')
  ws = join(dir, 'ws')
  mkdirSync(ws)
  store = new Store(':memory:')
  project = store.projects.register({ id: 'p', name: 'p', path: repo, source: 'opened', remoteUrl: null }, 'human:t')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('task workspaces that are not clones of the hub', () => {
  it('a pre-hub workspace is re-pointed at the hub, not deleted; its commit is saved under refs/maop/rescue', async () => {
    const t = store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'p' })
    const d = join(ws, t.id)
    git(dir, 'clone', '-q', repo, d)
    git(d, 'checkout', '-q', '-b', `task/${t.id}`)
    const sha = commit(d, 'work', 'agent work', 'agent')
    const w = await prepareProjectWorkspace(store, t, project, { workspacesDir: ws }, { mergePrerequisites: true, actor: 'w' })
    expect(has(d, sha)).toBe(true)
    expect(git(d, 'rev-parse', 'HEAD')).toBe(sha) // resumes the earlier work
    expect(realpathSync(git(d, 'remote', 'get-url', 'origin'))).toBe(realpathSync(w.hub))
    const rescued = git(w.hub, 'for-each-ref', '--format=%(objectname) %(refname)', `refs/maop/rescue/${t.id}`)
    expect(rescued).toContain(`${sha} refs/maop/rescue/${t.id}/`)
    expect(store.listEvents({ limit: 100 }).some((e) => JSON.stringify(e.data).includes('re-pointed it at the hub'))).toBe(true)
  })

  it('a workspaces folder reached through a symlink is still recognised as the hub clone and reused', async () => {
    const t = store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'p' })
    const link = join(dir, 'ws-link')
    symlinkSync(ws, link)
    const first = await prepareProjectWorkspace(store, t, project, { workspacesDir: link }, { mergePrerequisites: false, actor: 'w' })
    const sha = commit(first.dir, 'x', 'x', 'work')
    git(first.dir, 'remote', 'set-url', 'origin', `file://${first.hub}`) // a file:// URL through the link
    // the same workspace seen through the real path: origin recorded via the link
    await prepareProjectWorkspace(store, t, project, { workspacesDir: ws }, { mergePrerequisites: false, actor: 'w' })
    expect(git(join(ws, t.id), 'rev-parse', 'HEAD')).toBe(sha)
  })
})

describe('integration checkouts', () => {
  it('commits and uncommitted changes made in <parent>.integrate are saved into the hub before it is rebuilt', async () => {
    const hub = await ensureHub({ workspacesDir: ws }, project)
    const baseSha = git(repo, 'rev-parse', 'HEAD')
    const parent = { id: 't_parent' } as Task
    const plan = { parent, project, base: { branch: 'main', commit: baseSha }, parts: [], links: [], key: 'k' } as unknown as IntegrationPlan & { base: { branch: string; commit: string } }
    const first = await integrate({ workspacesDir: ws }, hub, plan)
    expect(first.ok).toBe(true)
    const idir = integrationDir({ workspacesDir: ws }, parent.id)
    // the owner "resolves" something there and commits, then edits more without committing
    const ownerSha = commit(idir, 'fix', 'resolution', 'owner resolution')
    writeFileSync(join(idir, 'a'), 'uncommitted edit\n')
    const second = await integrate({ workspacesDir: ws }, hub, plan)
    expect(second.rescued.length).toBe(2)
    const refs = git(hub, 'for-each-ref', '--format=%(objectname)', `refs/maop/rescue/${parent.id}.integrate`).split('\n')
    expect(refs).toContain(ownerSha)
    const snapshot = refs.find((r) => r !== ownerSha)!
    expect(git(hub, 'show', `${snapshot}:a`)).toBe('uncommitted edit')
    expect(existsSync(join(idir, 'fix'))).toBe(false) // rebuilt from the base
  })
})

describe('merging into a branch the owner is working on', () => {
  function setupResult(): string {
    const base = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-q', '-b', 'maop/res')
    const res = commit(repo, 'r', 'result\n', 'result')
    git(repo, 'checkout', '-q', 'main')
    commit(repo, 'b', 'x\n', 'b')
    commit(repo, 'a', '2\n', 'a2')
    git(repo, 'checkout', '-q', '-b', 'other', base)
    commit(repo, 'a', '3\n', 'a3')
    git(repo, 'checkout', '-q', 'main')
    return res
  }

  it('refuses while main is being rebased (HEAD detached), and main does not move', async () => {
    const res = setupResult()
    try {
      git(repo, 'rebase', 'other')
    } catch {
      /* stops on the conflict */
    }
    const before = git(repo, 'rev-parse', 'refs/heads/main')
    const out = await mergeResult(repo, 'main', res, 'merge')
    expect(out.ok).toBe(false)
    expect((out as { refused: string }).refused).toMatch(/main is in the middle of a rebase in .*git rebase --continue or --abort/)
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(before)
  })

  it('refuses while main is being bisected', async () => {
    const res = setupResult()
    git(repo, 'bisect', 'start')
    git(repo, 'bisect', 'bad')
    git(repo, 'bisect', 'good', 'HEAD~2')
    const out = await mergeResult(repo, 'main', res, 'merge')
    expect((out as { refused: string }).refused).toMatch(/middle of a bisect.*git bisect reset/)
  })

  it('refuses while a merge into main is in progress in a linked worktree', async () => {
    const res = setupResult()
    git(repo, 'checkout', '-q', 'other')
    const wt = join(dir, 'wt')
    git(repo, 'worktree', 'add', '-q', wt, 'main')
    try {
      git(wt, 'merge', 'other')
    } catch {
      /* conflict */
    }
    const out = await mergeResult(repo, 'main', res, 'merge')
    expect((out as { refused: string }).refused).toMatch(/middle of a merge in .*wt/)
  })
})
