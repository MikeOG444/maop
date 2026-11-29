import type { WorkerOutcome } from '@maop/core'
import type { RunContext, Runner, RunResult } from './types.ts'
import { sleep } from './util.ts'

interface MockScope {
  execute?: WorkerOutcome
  verify?: WorkerOutcome
}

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
    await sleep(50, ctx.signal) // simulate a little work; honors abort

    const mock = (task.scope as Record<string, unknown>)['mock'] as MockScope | undefined
    const canned = claim.step === 'verify' ? mock?.verify : mock?.execute
    if (canned) return { outcome: withRunnerUsage(canned) }

    if (claim.step === 'verify') {
      return {
        outcome: withRunnerUsage({
          status: 'delivered',
          verification: {
            verdict: 'pass',
            criteria: task.acceptanceCriteria.map((c) => ({
              criterion: c,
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
