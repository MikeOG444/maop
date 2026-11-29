import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MaopConfig, Task } from '@maop/core'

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
    return realpathSync(stdout.trim()) === realpathSync(dir)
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
