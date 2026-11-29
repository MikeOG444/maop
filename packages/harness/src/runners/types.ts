import type { Assignment, PinnedRole, WorkerOutcome } from '@maop/core'

/** Everything a runner needs to execute one assignment. */
export interface RunContext {
  assignment: Assignment
  role: PinnedRole
  workspaceDir: string
  /** The complete written handoff (see prompt.ts). */
  prompt: string
  /** Role instructions + boundary reminder, appended to the system prompt. */
  systemPromptAppend: string
  timeoutMs: number
  /** Aborted when the claim lease is lost or the worker shuts down. */
  signal: AbortSignal
  /** Called as soon as the runner knows its session id (recorded on the claim). */
  onSession?: (sessionId: string) => void
}

/** The normal result: a structured outcome to report through the fenced completeStep write. */
export interface RunOutcomeResult {
  release?: undefined
  outcome: WorkerOutcome
  sessionId?: string
  finalText?: string
}

/**
 * The runner asks the worker to release the claim instead of completing the
 * step: the task returns to its pre-claim state and an execute attempt is NOT
 * consumed (store.releaseClaim). Used e.g. for herder timeouts, where failing
 * the attempt would burn the budget on a run that produced no verdict.
 */
export interface RunReleaseResult {
  release: true
  reason: string
  sessionId?: string
}

export type RunResult = RunOutcomeResult | RunReleaseResult

export interface Runner {
  kind: string
  /**
   * The runner's declared worst-case NON-execution overhead in milliseconds:
   * time `run` may legitimately spend outside the agent's own `timeoutMs`
   * window (session setup, kill headroom, teardown). The worker's backstop
   * (runWithBackstop, worker.ts) adds it to its deadline so a runner's native
   * timeout path can win the race. Omitted means 0: the backstop allows only
   * its bare grace beyond `timeoutMs`.
   */
  readonly overheadMs?: number
  available(): Promise<boolean>
  run(ctx: RunContext): Promise<RunResult>
}
