import { PLANNER_ROLE, type WorkerOutcome } from '@maop/core'
import type { RunContext, Runner, RunResult } from './types.ts'
import { sleep } from './util.ts'
import { commitFiles } from '../hub.ts'

interface MockScope {
  execute?: WorkerOutcome
  verify?: WorkerOutcome
  /**
   * Outcome replayed when the claim runs as the planner role (a role-less
   * task's planning round). Falls back to `execute` when absent — needed
   * because a planned parent later re-enters execution against the SAME
   * scope, and that second claim must get the real execute outcome, not the
   * plan again.
   */
  plan?: WorkerOutcome
  /** Replayed for execute once the task carries an approved decision (resuming after awaiting_approval). */
  afterApproval?: WorkerOutcome
  /**
   * Execute only: make a real commit in the workspace and deliver it as a git
   * artifact. `files` are written whole, `append` is added to the end of a
   * file (so a dependent task visibly builds on its prerequisite's version).
   */
  commit?: { files?: Record<string, string>; append?: Record<string, string>; message?: string; summary?: string }
  /** Simulated work duration in ms (default 50, capped at 60s). Lets the demo show real execution overlap. */
  delayMs?: number
}

const DEFAULT_DELAY_MS = 50
const MAX_DELAY_MS = 60_000

/**
 * Same merge direction as the claude runner: the runner owns model/runner, so
 * they overwrite; every other usage field the mock outcome carries stands.
 */
function withRunnerUsage(outcome: WorkerOutcome): WorkerOutcome {
  return { ...outcome, usage: { ...(outcome.usage ?? {}), model: 'mock', runner: 'mock' } }
}

/**
 * Deterministic runner for tests and the demo. A task can pin exact outcomes
 * via `scope.mock = { execute?, verify? }`; otherwise both steps deliver.
 */
export class MockRunner implements Runner {
  readonly kind = 'mock'

  async available(): Promise<boolean> {
    return true
  }

  async run(ctx: RunContext): Promise<RunResult> {
    const { task, claim } = ctx.assignment
    const mock = (task.scope as Record<string, unknown>)['mock'] as MockScope | undefined
    const delay =
      typeof mock?.delayMs === 'number' && Number.isFinite(mock.delayMs) && mock.delayMs >= 0
        ? Math.min(mock.delayMs, MAX_DELAY_MS)
        : DEFAULT_DELAY_MS
    await sleep(delay, ctx.signal) // simulate a little work; honors abort

    const approved = ctx.assignment.approvals.length > 0
    const canned =
      claim.step === 'execute' && claim.role !== PLANNER_ROLE && approved && mock?.afterApproval
        ? mock.afterApproval
        : claim.step === 'verify'
        ? mock?.verify
        : claim.role === PLANNER_ROLE
          ? mock?.plan ?? mock?.execute
          : mock?.execute
    if (canned) return { outcome: withRunnerUsage(canned) }

    if (claim.step === 'execute' && claim.role !== PLANNER_ROLE && mock?.commit) {
      const c = mock.commit
      const sha = await commitFiles(ctx.workspaceDir, c.files ?? {}, c.message ?? `${task.title}`, { append: c.append })
      return {
        outcome: withRunnerUsage({
          status: 'delivered',
          artifact: {
            kind: 'git',
            commit: sha,
            paths: [...Object.keys(c.files ?? {}), ...Object.keys(c.append ?? {})],
            summary: c.summary ?? `mock commit for ${task.title}`,
          },
          checks: [{ name: 'mock-check', status: 'pass' }],
        }),
      }
    }

    if (claim.step === 'verify') {
      return {
        outcome: withRunnerUsage({
          status: 'delivered',
          verification: {
            verdict: 'pass',
            criteria: task.acceptanceCriteria.map((c) => ({
              id: c.id,
              criterion: c.text,
              status: 'pass' as const,
              evidence: 'mock',
            })),
          },
        }),
      }
    }

    return {
      outcome: withRunnerUsage({
        status: 'delivered',
        artifact: { kind: 'text', summary: `mock execution of ${task.title}`, content: 'done' },
        checks: [{ name: 'mock-check', status: 'pass' }],
      }),
    }
  }
}
