import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Delivery, MaopConfig, Task } from '@maop/core'

const execFileP = promisify(execFile)
const GIT_TIMEOUT_MS = 120_000

async function git(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileP('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    const e = err as Error & { stderr?: string }
    const stderr = e.stderr?.trim()
    throw new Error(`git ${args.join(' ')} failed${cwd ? ` in ${cwd}` : ''}: ${stderr || e.message}`)
  }
}

/**
 * True when `dir` is itself the top level of a working tree. A half-finished
 * clone (SIGKILL/power loss mid-clone) or a plain directory fails this — and
 * the toplevel comparison also rejects a plain subdirectory that would make
 * git discover an ENCLOSING repository (workspacesDir often lives inside the
 * user's own project), where a checkout would mutate the user's working tree.
 */
async function isWorkingTreeRoot(dir: string): Promise<boolean> {
  try {
    const { stdout } = await git(['rev-parse', '--show-toplevel'], dir)
    return realpathSync.native(stdout.trim()) === realpathSync.native(dir)
  } catch {
    return false
  }
}

/**
 * Provision the per-task workspace (one isolated checkout per task, principle 9):
 * `<workspacesDir>/<taskId>`. With a repo in scope, clone on first use and put
 * the checkout on the task branch; an existing VALID checkout is reused
 * (a retry resumes it — no fetch in v0.1), while a directory that is not a
 * working-tree root (half-clone, or a plain dir left by an earlier no-repo
 * scope) is deleted and re-cloned so one bad attempt cannot poison every
 * retry. Always creates `<dir>/.maop` for the outcome protocol, and always
 * clears any leftover `.maop/outcome.json` so a previous attempt's stale file
 * can never be recorded as THIS attempt's outcome.
 */
export async function prepareWorkspace(task: Task, config: MaopConfig): Promise<string> {
  const dir = join(config.workspacesDir, task.id)

  if (task.scope.repo) {
    if (existsSync(dir) && !(await isWorkingTreeRoot(dir))) {
      // half-clone or non-repo leftover: reuse would fail every retry
      rmSync(dir, { recursive: true, force: true })
    }
    if (!existsSync(dir)) {
      mkdirSync(config.workspacesDir, { recursive: true })
      await git(['clone', task.scope.repo, dir])
      if (!(await isWorkingTreeRoot(dir))) {
        throw new Error(`git clone of ${task.scope.repo} did not produce a working tree at ${dir}`)
      }
    }
    const branch = task.scope.branch ?? `task/${task.id}`
    try {
      await git(['checkout', branch], dir)
    } catch {
      // branch does not exist yet: create it from the current HEAD
      await git(['checkout', '-b', branch], dir)
    }
  } else {
    mkdirSync(dir, { recursive: true })
  }

  mkdirSync(join(dir, '.maop'), { recursive: true })
  // stale-outcome guard: every attempt starts with no outcome file, so when
  // one appears after the run it was written by THIS attempt (parseOutcome
  // trusts the file over fenced text for exactly this reason).
  rmSync(join(dir, '.maop', 'outcome.json'), { force: true })
  return dir
}

async function hasCommit(dir: string, sha: string): Promise<boolean> {
  try {
    await git(['cat-file', '-e', `${sha}^{commit}`], dir)
    return true
  } catch {
    return false
  }
}

/**
 * The verification workspace for a code delivery: a clean checkout, rebuilt
 * every time, detached at exactly the commit the delivery recorded, never
 * the task branch tip, which may have moved on since. The commit is taken from the
 * repository, or, when the executor committed without pushing, from the
 * task's execution workspace. Setup fails when the delivery records no commit
 * or the commit is unavailable: a verifier must not check some other version.
 */
export async function prepareVerifyWorkspace(task: Task, delivery: Delivery, config: MaopConfig): Promise<string> {
  const sha = delivery.artifact.commit?.trim()
  if (!sha) throw new Error(`the delivery for ${task.id} records no commit; code cannot be verified without its exact version`)
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`the delivery for ${task.id} records an invalid commit "${sha}"`)
  const repo = delivery.artifact.repo ?? task.scope.repo
  if (!repo) throw new Error(`the delivery for ${task.id} names no repository to verify commit ${sha} in`)

  const dir = join(config.workspacesDir, `${task.id}.verify`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(config.workspacesDir, { recursive: true })
  await git(['clone', '--quiet', '--no-checkout', repo, dir])
  if (!(await hasCommit(dir, sha))) {
    const exec = join(config.workspacesDir, task.id)
    if (existsSync(exec) && (await isWorkingTreeRoot(exec))) {
      try {
        await git(['fetch', '--quiet', exec, '+refs/heads/*:refs/remotes/execution/*'], dir)
      } catch {
        // fall through to the availability check below
      }
    }
  }
  if (!(await hasCommit(dir, sha))) {
    // project code is saved to the project's hub before its delivery is recorded
    const hub = join(config.workspacesDir, '_hub', `${task.project}.git`)
    if (existsSync(join(hub, 'HEAD'))) {
      try {
        await git(['fetch', '--quiet', '--no-tags', hub, sha], dir)
      } catch {
        try {
          await git(['fetch', '--quiet', '--no-tags', hub, '+refs/maop/commits/*:refs/maop/commits/*'], dir)
        } catch {
          // fall through to the availability check below
        }
      }
    }
  }
  if (!(await hasCommit(dir, sha))) {
    throw new Error(`commit ${sha} is not available in ${repo}, the project hub or the task's execution workspace; the delivery cannot be verified at its recorded version`)
  }
  await git(['checkout', '--quiet', '--detach', sha], dir)
  const head = (await git(['rev-parse', 'HEAD'], dir)).stdout.trim()
  if (!head.toLowerCase().startsWith(sha.toLowerCase())) {
    throw new Error(`verification checkout is at ${head}, not the recorded commit ${sha}`)
  }
  mkdirSync(join(dir, '.maop'), { recursive: true })
  rmSync(join(dir, '.maop', 'outcome.json'), { force: true })
  return dir
}
