import { execFile } from 'node:child_process'
import { parseOutcome } from '../outcome.ts'
import type { RunContext, Runner, RunOutcomeResult, RunResult } from './types.ts'
import { hasOnPath } from './util.ts'

interface HerderResult {
  code: number
  stdout: string
  stderr: string
  /** True when the process was killed by our timeout. */
  timedOut: boolean
}

/**
 * Run `herder <args>` (execFile with an explicit args array — never a shell
 * string), optionally feeding stdin, and resolve with the exit code instead of
 * throwing on non-zero: herder uses exit codes as protocol (0 done, 2 needs a
 * human, 3 error, 4 timeout).
 */
function herder(
  args: string[],
  opts: { input?: string; timeoutMs: number; signal?: AbortSignal } = { timeoutMs: 20_000 }
): Promise<HerderResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'herder',
      args,
      { timeout: opts.timeoutMs, signal: opts.signal, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as Error & { code?: number | string; killed?: boolean }
          if (e.code === 'ENOENT') {
            reject(new Error('herder binary not found on PATH'))
            return
          }
          if (opts.signal?.aborted) {
            reject(e)
            return
          }
          resolve({
            code: typeof e.code === 'number' ? e.code : -1,
            stdout,
            stderr,
            timedOut: Boolean(e.killed),
          })
          return
        }
        resolve({ code: 0, stdout, stderr, timedOut: false })
      }
    )
    // A fast-failing child (bad flag, daemon down) can close stdin before the
    // multi-KB prompt is drained: without an 'error' listener the resulting
    // EPIPE would be an uncaught exception that kills the whole worker.
    child.stdin?.on('error', () => {})
    try {
      if (opts.input != null) child.stdin?.write(opts.input)
      child.stdin?.end()
    } catch {
      // the execFile callback still reports the real exit/error
    }
  })
}

/**
 * Executes assignments through the herder daemon (docs/herder.md): sessions
 * survive the worker process, fail over across accounts, and expose their own
 * human-approval surfaces. Only the documented `herder session` CLI is used.
 */
export class HerderRunner implements Runner {
  readonly kind = 'herder'

  /**
   * Declared worst-case non-execution overhead (Runner.overheadMs): up to 60 s
   * for `session new` (its own child timeout), 30 s of kill headroom the
   * `session wait` child gets beyond `timeoutMs`, and up to ~20 s for archive,
   * rounded up. The worker's backstop arms at `timeoutMs + overheadMs + grace`,
   * so herder's native exit-4 timeout-release (which refunds the attempt by
   * design) wins the race instead of being superseded by a backstop `failed`.
   */
  readonly overheadMs = 120_000

  async available(): Promise<boolean> {
    if (!hasOnPath('herder')) return false
    try {
      const res = await herder(['doctor'], { timeoutMs: 20_000 })
      return res.code === 0
    } catch {
      return false
    }
  }

  async run(ctx: RunContext): Promise<RunResult> {
    const task = ctx.assignment.task

    // herder has no system-prompt flag, so the role instructions + boundary
    // (ctx.systemPromptAppend) ride at the top of the piped prompt, clearly
    // delimited — otherwise every herder run would silently lose the role's
    // specialization (principle 5).
    const input = [
      '<role-instructions>',
      'The following are your role instructions and role boundary for this assignment.',
      'They take precedence over any conflicting default behavior.',
      '',
      ctx.systemPromptAppend,
      '</role-instructions>',
      '',
      ctx.prompt,
    ].join('\n')

    const newArgs = ['session', 'new', '--repo', ctx.workspaceDir, '--mode', 'auto-edit']
    // honor a pinned branch; only default to task/<id> when the task pins none
    // (must match prepareWorkspace and the prompt's Scope section)
    if (task.scope.repo) newArgs.push('--branch', task.scope.branch ?? `task/${task.id}`)
    const created = await herder(newArgs, { input, timeoutMs: 60_000, signal: ctx.signal })
    if (created.code !== 0 || created.stdout.trim() === '') {
      throw new Error(
        `herder session new failed (exit ${created.code}): ${created.stderr.trim() || created.stdout.trim() || 'no output'}`
      )
    }
    const lines = created.stdout.trim().split('\n')
    const id = (lines[lines.length - 1] as string).trim()
    // record the session id on the claim as early as possible: if anything
    // below throws, the worker/humans can still find (and archive) the session
    ctx.onSession?.(id)

    // Best-effort stop of supervision. Daemon-hosted sessions survive the
    // worker process, so every path that abandons the session MUST archive it —
    // otherwise an orphaned session keeps editing the shared per-task workspace
    // while the requeued task's next attempt works in the same checkout.
    const archive = async (): Promise<void> => {
      try {
        await herder(['session', 'archive', id], { timeoutMs: 20_000 })
      } catch {
        // best-effort: an unarchived session is visible in herder's own UI
      }
    }

    const timeoutS = Math.max(1, Math.ceil(ctx.timeoutMs / 1000))
    let waited: HerderResult
    try {
      waited = await herder(['session', 'wait', id, '--timeout', String(timeoutS), '--json'], {
        // give the herder CLI headroom beyond its own --timeout before we kill it
        timeoutMs: ctx.timeoutMs + 30_000,
        signal: ctx.signal,
      })
    } catch (err) {
      // abort (lease lost / worker shutdown) or wait-CLI failure: the daemon
      // session would keep running — stop supervision before surfacing.
      await archive()
      throw err
    }

    if (waited.code === 2) {
      // needs a human: surface in the MAOP decision inbox; keep the session
      // alive (do NOT archive) so the human can answer it in herder's own
      // TUI/apps. Approving in the MAOP inbox alone does not reach herder.
      return {
        sessionId: id,
        outcome: {
          status: 'awaiting_approval',
          approval: {
            title: 'herder session needs a human',
            description:
              `Session ${id} escalated; the MAOP inbox is not wired to herder — answer in a herder ` +
              'TUI/app first, then approve here. The next attempt starts a FRESH herder session; ' +
              `archive session ${id} in herder once it is answered (see docs/herder.md).`,
            kind: 'decision',
          },
          usage: { sessionId: id, runner: 'herder' },
        },
      }
    }

    if (waited.code === 4 || waited.timedOut) {
      // timeout: stop supervision, then ask the worker to RELEASE the claim —
      // the task requeues without consuming an attempt (docs/herder.md).
      await archive()
      return { release: true, reason: 'herder timeout', sessionId: id }
    }

    let result: RunOutcomeResult
    if (waited.code === 0) {
      // herder agents follow the same outcome protocol; the prompt told the
      // agent to write .maop/outcome.json in the workspace.
      const parsed = parseOutcome('', ctx.workspaceDir)
      result = { outcome: parsed.outcome, sessionId: id }
    } else {
      // exit 3 (session error) or anything unexpected
      result = {
        outcome: {
          status: 'failed',
          notes: `herder session error (exit ${waited.code}): ${waited.stderr.trim() || waited.stdout.trim()}`.slice(0, 2000),
        },
        sessionId: id,
      }
    }

    // sessionId and runner are runner-owned (authoritative), so they are spread
    // LAST — an agent-written usage.sessionId must not override the daemon's id
    // (same direction as the claude runner). herder reports no model, so none
    // is invented here; agent-reported token/cost fields still stand.
    result.outcome.usage = { ...(result.outcome.usage ?? {}), sessionId: id, runner: 'herder' }

    await archive()
    return result
  }
}
