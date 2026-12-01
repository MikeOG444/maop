/**
 * A local copy of a PRD's published result: a folder the owner can open, run,
 * test and edit, without merging anything into their base branch.
 *
 * The verified result is published as branch maop/<slug>-<id> in the project
 * repository, but the owner's folder shows whatever branch they have checked
 * out, so the work is invisible there by design. "Open locally" checks that
 * branch out into its own folder next to the project, as a git worktree of the
 * project repository:
 *
 *     <project path>-maop/<slug>-<id>/
 *
 * Real files on the real branch: commits made there land on maop/<slug>-<id>.
 * The project folder, its checked-out branch and its working tree are never
 * touched. Opening again reuses the folder; a clean copy that is behind the
 * published commit is fast-forwarded to it.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

async function git(args: string[], cwd: string): Promise<string> {
  try {
    return (await execFileP('git', args, { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
  } catch (err) {
    const e = err as Error & { stderr?: string }
    throw new Error(`git ${args[0]} failed: ${e.stderr?.trim() || e.message}`)
  }
}

export interface LocalCopy {
  /** Where the copy lives (or would live). */
  path: string
  exists: boolean
  /** The branch it has checked out (null: not a copy, or detached). */
  branch: string | null
  head: string | null
  /** Uncommitted changes in the copy. */
  dirty: number
  /** The copy is behind the published commit (a newer result was published). */
  behind: boolean
}

/** The folder a result branch is copied to: a sibling of the project, never inside it. */
export function localCopyPath(projectPath: string, branch: string): string {
  const leaf = branch.replace(/^maop\//, '').replace(/[^\w.-]+/g, '-') || 'result'
  return join(dirname(projectPath), `${basename(projectPath)}-maop`, leaf)
}

const same = (a: string, b: string) => {
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

/** Is `dir` a worktree of the repository at `repo`? */
async function isWorktreeOf(dir: string, repo: string): Promise<boolean> {
  try {
    const list = await git(['worktree', 'list', '--porcelain'], repo)
    return list.split('\n').some((l) => l.startsWith('worktree ') && same(l.slice('worktree '.length), dir))
  } catch {
    return false
  }
}

export async function localCopyStatus(projectPath: string, branch: string, commit: string): Promise<LocalCopy> {
  const path = localCopyPath(projectPath, branch)
  const out: LocalCopy = { path, exists: false, branch: null, head: null, dirty: 0, behind: false }
  if (!existsSync(path) || !(await isWorktreeOf(path, projectPath))) return out
  out.exists = true
  try {
    out.branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], path)) || null
  } catch {
    out.branch = null
  }
  out.head = await git(['rev-parse', 'HEAD'], path)
  out.dirty = (await git(['status', '--porcelain'], path)).split('\n').filter(Boolean).length
  if (out.head !== commit) {
    try {
      await git(['merge-base', '--is-ancestor', out.head, commit], path)
      out.behind = true
    } catch {
      out.behind = false // the owner committed on top, or it is unrelated: leave it alone
    }
  }
  return out
}

/**
 * Create (or refresh) the local copy of `branch`. Refuses, never overwrites,
 * when the folder exists and is not a worktree of this project.
 */
export async function openLocalCopy(projectPath: string, branch: string, commit: string): Promise<LocalCopy & { created: boolean; updated: boolean; note: string | null }> {
  const path = localCopyPath(projectPath, branch)
  if (existsSync(path) && !(await isWorktreeOf(path, projectPath))) {
    if (readdirSync(path).length > 0) {
      throw new Error(`${path} already exists and is not a copy MAOP made; move it aside and open again`)
    }
  }
  let created = false
  let updated = false
  let note: string | null = null
  if (!(await isWorktreeOf(path, projectPath))) {
    mkdirSync(dirname(path), { recursive: true })
    try {
      await git(['worktree', 'add', '--quiet', path, branch], projectPath)
    } catch (err) {
      // the branch is already checked out somewhere (e.g. the owner switched to it):
      // a detached copy at the same commit still shows the files
      if (!/already (checked out|used by worktree)/i.test(String(err))) throw err
      await git(['worktree', 'add', '--quiet', '--detach', path, commit], projectPath)
      note = `${branch} is checked out elsewhere, so this copy is detached at ${commit.slice(0, 12)}`
    }
    created = true
  }
  const status = await localCopyStatus(projectPath, branch, commit)
  if (!created && status.behind) {
    if (status.dirty > 0) note = `a newer result (${commit.slice(0, 12)}) was published, but this copy has uncommitted changes, so it was left as it is`
    else {
      await git(['merge', '--ff-only', '--quiet', commit], path)
      updated = true
    }
  }
  return { ...(await localCopyStatus(projectPath, branch, commit)), created, updated, note }
}

export type RevealApp = 'finder' | 'vscode'

/** Show a folder in the file manager or open it in VS Code, on this machine. Never a shell; fixed programs only. */
export async function revealFolder(path: string, app: RevealApp): Promise<void> {
  if (!existsSync(path)) throw new Error(`${path} does not exist`)
  if (app === 'vscode') {
    try {
      await execFileP('code', [path], { timeout: 15_000 })
      return
    } catch {
      if (process.platform !== 'darwin') throw new Error("VS Code's 'code' command is not on PATH (VS Code: Shell Command: Install 'code' command in PATH)")
      await execFileP('open', ['-a', 'Visual Studio Code', path], { timeout: 15_000 })
      return
    }
  }
  if (process.platform === 'darwin') await execFileP('open', [path], { timeout: 15_000 })
  else if (process.platform === 'win32') await execFileP('explorer', [path], { timeout: 15_000 })
  else await execFileP('xdg-open', [path], { timeout: 15_000 })
}
