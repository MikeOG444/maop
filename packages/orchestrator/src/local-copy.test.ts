import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { localCopyPath, localCopyStatus, openLocalCopy } from './local-copy.ts'

let dir: string
let repo: string
const git = (args: string[], cwd = repo) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim()
const BRANCH = 'maop/shift-summary-c0aacd'

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'maop-local-copy-')))
  repo = join(dir, 'project-test')
  mkdirSync(repo)
  git(['init', '-q', '-b', 'main'])
  git(['commit', '-q', '--allow-empty', '-m', 'Initialize project'])
  // a published result: a branch the owner does not have checked out
  git(['switch', '-q', '-c', BRANCH])
  writeFileSync(join(repo, 'summary.mjs'), 'export const v = 1\n')
  git(['add', '.'])
  git(['commit', '-q', '-m', 'Add summary'])
  git(['switch', '-q', 'main'])
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const head = (b: string) => git(['rev-parse', b])

it('opens the result branch as its own folder next to the project; the project folder is untouched', async () => {
  const commit = head(BRANCH)
  const copy = await openLocalCopy(repo, BRANCH, commit)
  expect(copy.path).toBe(join(dir, 'project-test-maop', 'shift-summary-c0aacd'))
  expect(copy).toMatchObject({ created: true, exists: true, branch: BRANCH, head: commit, dirty: 0, behind: false })
  expect(readFileSync(join(copy.path, 'summary.mjs'), 'utf8')).toContain('v = 1')
  // the owner's folder still shows main, with no new files
  expect(git(['symbolic-ref', '--short', 'HEAD'])).toBe('main')
  expect(existsSync(join(repo, 'summary.mjs'))).toBe(false)
  expect(git(['status', '--porcelain'])).toBe('')
  // opening again reuses it
  expect((await openLocalCopy(repo, BRANCH, commit)).created).toBe(false)
})

it('a newer published commit fast-forwards a clean copy, and leaves a copy with uncommitted changes alone', async () => {
  const first = head(BRANCH)
  const copy = await openLocalCopy(repo, BRANCH, first)
  // a newer result lands on the branch (in the copy's own worktree, as the branch is checked out there)
  writeFileSync(join(copy.path, 'summary.mjs'), 'export const v = 2\n')
  git(['commit', '-q', '-am', 'v2'], copy.path)
  const second = head(BRANCH)
  git(['update-ref', 'refs/maop-test/second', second]) // keep it reachable, as the hub/publication does
  git(['reset', '-q', '--hard', first], copy.path) // the copy (and its branch) are now behind the published commit
  expect((await localCopyStatus(repo, BRANCH, second)).behind).toBe(true)
  const updated = await openLocalCopy(repo, BRANCH, second)
  expect(updated).toMatchObject({ updated: true, head: second })
  // dirty copy: not touched
  git(['reset', '-q', '--hard', first], copy.path)
  writeFileSync(join(copy.path, 'notes.txt'), 'mine')
  const kept = await openLocalCopy(repo, BRANCH, second)
  expect(kept.updated).toBe(false)
  expect(kept.note).toMatch(/uncommitted changes/)
  expect(readFileSync(join(copy.path, 'notes.txt'), 'utf8')).toBe('mine')
})

it('never overwrites a folder it did not make', async () => {
  const path = localCopyPath(repo, BRANCH)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'keep.txt'), 'owner file')
  await expect(openLocalCopy(repo, BRANCH, head(BRANCH))).rejects.toThrow(/not a copy MAOP made/)
  expect(readFileSync(join(path, 'keep.txt'), 'utf8')).toBe('owner file')
})

it('when the owner already has the branch checked out, the copy is detached at the same commit', async () => {
  git(['switch', '-q', BRANCH])
  const copy = await openLocalCopy(repo, BRANCH, head(BRANCH))
  expect(copy.created).toBe(true)
  expect(copy.branch).toBeNull()
  expect(copy.head).toBe(head(BRANCH))
  expect(copy.note).toMatch(/checked out elsewhere/)
})
