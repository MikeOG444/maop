// The Git side of project delivery against real temporary repositories:
// publication only ever adds a new ref, and merging a result into the base
// branch is a fast-forward or a conflict-free merge commit, refused when it
// would need conflict resolution — without disturbing a checked-out tree.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mergeResult, publishResult, resultBranchName } from '../src/hub.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let dir: string
let repo: string
let hub: string
let base: string

function commit(cwd: string, file: string, content: string, msg: string): string {
  writeFileSync(join(cwd, file), content)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-qm', msg)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** A result commit made from `base` in a separate clone, saved into a bare hub. */
function result(file: string, content: string): string {
  const work = join(dir, `work-${Math.random().toString(36).slice(2)}`)
  git(dir, 'clone', '-q', repo, work)
  git(work, 'checkout', '-q', base)
  const sha = commit(work, file, content, `result ${file}`)
  git(work, 'push', '-q', hub, `${sha}:refs/maop/commits/${sha}`)
  return sha
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-hub-')))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  base = commit(repo, 'a.txt', 'one\ntwo\nthree\n', 'base')
  hub = join(dir, 'hub.git')
  git(dir, 'init', '-q', '--bare', hub)
  git(hub, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('publication', () => {
  it('adds a branch without touching the checkout, is idempotent, and never moves a different branch', async () => {
    const sha = result('b.txt', 'b\n')
    writeFileSync(join(repo, 'a.txt'), 'owner edit\n')
    const first = await publishResult(repo, hub, sha, 'maop/feature-abc123')
    expect(first).toEqual({ branch: 'maop/feature-abc123', commit: sha, existed: false })
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('owner edit\n')
    expect((await publishResult(repo, hub, sha, 'maop/feature-abc123')).existed).toBe(true)
    const other = result('c.txt', 'c\n')
    const second = await publishResult(repo, hub, other, 'maop/feature-abc123')
    expect(second.branch).toBe('maop/feature-abc123-2')
    expect(git(repo, 'rev-parse', 'maop/feature-abc123')).toBe(sha)
  })

  it('names the branch after the PRD', () => {
    expect(resultBranchName({ id: 't_0abc123def456789', title: 'Add CSV export!' })).toBe('maop/add-csv-export-456789')
  })
})

describe('merging a result into the base branch', () => {
  it('makes a merge commit outside the tree when the base moved on without conflict', async () => {
    const sha = result('b.txt', 'b\n')
    await publishResult(repo, hub, sha, 'maop/r')
    git(repo, 'checkout', '-q', '-b', 'other')
    const moved = (git(repo, 'checkout', '-q', 'main'), commit(repo, 'c.txt', 'c\n', 'owner moved main'))
    git(repo, 'checkout', '-q', 'other') // main is not checked out: moved by a compare-and-swap ref update
    const out = await mergeResult(repo, 'main', sha, 'Merge maop/r')
    expect(out).toMatchObject({ ok: true, fastForward: false, alreadyMerged: false, updatedCheckout: null })
    const merged = git(repo, 'rev-parse', 'main')
    expect(git(repo, 'rev-list', '--parents', '-n', '1', merged).split(' ').slice(1)).toEqual([moved, sha])
    expect(git(repo, 'show', 'main:b.txt')).toBe('b')
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('other')
    expect((await mergeResult(repo, 'main', sha, 'x')) as { alreadyMerged?: boolean }).toMatchObject({ ok: true, alreadyMerged: true })
  })

  it('refuses when the merge needs conflict resolution, changing nothing', async () => {
    const sha = result('a.txt', 'one\nTWO by maop\nthree\n')
    await publishResult(repo, hub, sha, 'maop/r')
    const moved = commit(repo, 'a.txt', 'one\nTWO by owner\nthree\n', 'owner edit')
    const out = await mergeResult(repo, 'main', sha, 'Merge maop/r')
    expect(out.ok).toBe(false)
    expect((out as { refused: string }).refused).toMatch(/needs conflict resolution in a\.txt/)
    expect(git(repo, 'rev-parse', 'main')).toBe(moved)
    expect(git(repo, 'status', '--porcelain')).toBe('')
  })
})
