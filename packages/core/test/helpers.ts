import {
  type ArtifactRef,
  type Assignment,
  type CompleteResult,
  Store,
  type Task,
  type TaskSpecInput,
} from '../src/index.ts'

export const PAST_ISO = new Date(Date.now() - 60_000).toISOString()
export const FUTURE_ISO = new Date(Date.now() + 60 * 60_000).toISOString()

export const GIT_ARTIFACT: ArtifactRef = {
  kind: 'git',
  repo: 'git@example.com:acme/widgets.git',
  branch: 'task/widget',
  commit: 'abc1234def5678',
  summary: 'Implemented the widget on the task branch',
}

/** The handoff fields every claimable task needs, for tests that build specs inline. */
export const READY_HANDOFF = {
  acceptanceCriteria: ['it is done'],
  deliverable: 'Inline text',
  scope: { notes: 'test scope' },
}

/** What a code delivery must record alongside its commit. */
export const GIT_CHECKS = [{ name: 'tsc', status: 'pass' as const }]

/** A spec complete enough to land in `tasked` (title + outcome + owner). */
export function fullSpec(overrides: Partial<TaskSpecInput> = {}): TaskSpecInput {
  return {
    title: 'Implement widget',
    outcome: 'Widget implemented, tested, and committed on the task branch',
    owner: 'human:mike',
    role: 'implementer',
    verifyRole: 'verifier',
    acceptanceCriteria: ['code compiles', 'tests pass'],
    deliverable: 'A commit on the task branch',
    scope: { notes: 'The widget module only' },
    ...overrides,
  }
}

/** Create a complete task and move it tasked -> ready. */
export function readyTask(store: Store, overrides: Partial<TaskSpecInput> = {}): Task {
  const t = store.createTask(fullSpec(overrides), 'orchestrator')
  const moved = store.transition(t.id, ['tasked'], 'ready', 'orchestrator')
  if (!moved) throw new Error(`task ${t.id} did not reach ready (state=${t.state})`)
  return moved
}

/** One result with evidence per fullSpec criterion: what a complete verification looks like. */
export const PASS_VERIFICATION = {
  verdict: 'pass' as const,
  criteria: [
    { criterion: 'code compiles', status: 'pass' as const, evidence: 'tsc --noEmit clean' },
    { criterion: 'tests pass', status: 'pass' as const, evidence: 'vitest 12 passed' },
  ],
}
export const FAIL_VERIFICATION = {
  verdict: 'fail' as const,
  criteria: [
    { criterion: 'code compiles', status: 'pass' as const, evidence: 'tsc --noEmit clean' },
    { criterion: 'tests pass', status: 'fail' as const, evidence: '2 failing' },
  ],
}

/** Reports a version for any role: tests that are not about pins need every claim to carry one. */
export const ANY_VERSION: Record<string, string> = new Proxy({}, { get: (_t, key) => (typeof key === 'string' ? 'v-test' : undefined) })

export function claimExecute(store: Store, roles: string[] = ['implementer'], agentId = 'agent:w1'): Assignment {
  const asg = store.claimNext({ agentId, roles, roleVersions: ANY_VERSION })
  if (!asg) throw new Error('expected an execute claim, got null')
  return asg
}

export function claimVerify(store: Store, roles: string[] = ['verifier'], agentId = 'agent:v1'): Assignment {
  const asg = store.claimNext({ agentId, roles, roleVersions: ANY_VERSION })
  if (!asg) throw new Error('expected a verify claim, got null')
  return asg
}

/** create -> ready -> claim execute -> deliver with a git artifact. */
export function driveToDelivered(
  store: Store,
  overrides: Partial<TaskSpecInput> = {}
): { task: Task; executeClaimToken: string } {
  const task = readyTask(store, overrides)
  const asg = claimExecute(store, [task.role ?? 'implementer'])
  const res = store.completeStep(asg.claim.token, {
    status: 'delivered',
    artifact: GIT_ARTIFACT,
    checks: [{ name: 'tsc', status: 'pass' }],
    evidence: 'npx tsc --noEmit clean',
  })
  expectOk(res)
  return { task: store.getTask(task.id)!, executeClaimToken: asg.claim.token }
}

export function expectOk(res: CompleteResult): Extract<CompleteResult, { ok: true }> {
  if (!res.ok) throw new Error(`expected ok result, got ${res.reason}${res.detail ? `: ${res.detail}` : ''}`)
  return res
}

export function expectErr(res: CompleteResult): Extract<CompleteResult, { ok: false }> {
  if (res.ok) throw new Error(`expected failure, got ok transition "${res.transition}"`)
  return res
}

export function forceExpireClaim(store: Store, claimId: string): void {
  store.db.prepare(`UPDATE claims SET expires_at = ? WHERE id = ?`).run(PAST_ISO, claimId)
}

export function clearRunAfter(store: Store, taskId: string): void {
  store.db.prepare(`UPDATE tasks SET run_after = NULL WHERE id = ?`).run(taskId)
}

export function eventTypes(store: Store, taskId: string): string[] {
  return store.listEvents({ taskId, limit: 1000 }).map((e) => e.type)
}

export function claimRow(store: Store, claimId: string): { status: string; expires_at: string } {
  return store.db.prepare(`SELECT status, expires_at FROM claims WHERE id = ?`).get(claimId) as {
    status: string
    expires_at: string
  }
}

export function revisionRows(store: Store, taskId: string): { revision: number; spec: string; reason: string | null }[] {
  return store.db
    .prepare(`SELECT revision, spec, reason FROM task_revisions WHERE task_id = ? ORDER BY revision ASC`)
    .all(taskId) as { revision: number; spec: string; reason: string | null }[]
}
