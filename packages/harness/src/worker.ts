import { randomBytes } from 'node:crypto'
import { installSkillsIntoWorkspace, type Catalog } from '@maop/catalog'
import { PLANNER_ROLE, type Delivery, type MaopConfig, type Store, type Task, type WorkerOutcome } from '@maop/core'
import { buildPrompt, buildSystemPromptAppend, type PromptExtras } from './prompt.ts'
import { createRunner, type Runner, type RunnerKind } from './runners/index.ts'
import type { RunContext, RunResult } from './runners/types.ts'
import { checkOutcome } from './plan-check.ts'
import { prepareVerifyWorkspace, prepareWorkspace } from './workspace.ts'
import { prepareProjectWorkspace, saveToHub, type ProjectWorkspace } from './hub.ts'

/**
 * Headroom past the role's timeoutMs plus the runner's declared overheadMs
 * before the worker-level backstop fires.
 */
export const BACKSTOP_GRACE_MS = 30_000

/**
 * How often a busy worker refreshes its workers row. Must stay well inside the
 * orchestrator's 30s offline cutoff, so it cannot follow the claim lease: at
 * the default 5 min lease, leaseMs/3 is 100s.
 */
export const WORKER_HEARTBEAT_MS = 10_000

/** Cap on ALL dependency content in one handoff prompt. */
const DEP_TOTAL_MAX_CHARS = 60_000

/** Cap on each dependency's inline artifact content in a handoff prompt. */
const DEP_CONTENT_MAX_CHARS = 12_000

/** A dependency's inline deliverable: dependents run in other workspaces and cannot read it any other way. */
function inlineContent(content: string | undefined, indent = '  '): string {
  if (!content) return ''
  const body =
    content.length > DEP_CONTENT_MAX_CHARS ? `${content.slice(0, DEP_CONTENT_MAX_CHARS)}\n[truncated]` : content
  return `\n${indent}Delivered content:\n` + body.split('\n').map((l) => `${indent}  ` + l).join('\n')
}

/**
 * One entry per dependency: its title, state, the summary of its latest
 * delivery, and that delivery's inline content, since a dependent runs in
 * its own workspace and cannot read the content any other way. An ASSEMBLED
 * dependency (a planned parent closed by MAOP) carries links instead of
 * content, so each linked part's exact verified version is shown too, down
 * nested assemblies.
 */
export function dependencySummaries(store: Store, task: Task): string[] {
  const parts = (delivery: Delivery | undefined, indent: string, seen: Set<string>): string => {
    if (!delivery) return ''
    let out = inlineContent(delivery.artifact.content, indent)
    for (const l of delivery.artifact.links ?? []) {
      if (seen.has(l.deliveryId)) continue
      seen.add(l.deliveryId)
      out += `\n${indent}Verified part "${l.title}" (${l.taskId}, delivery ${l.deliveryId}): ${l.summary}`
      // an assembled delivery already carries its parts' content; older ones only link it
      if (!delivery.artifact.content) out += parts(store.getDelivery(l.deliveryId), indent + '  ', seen)
    }
    return out
  }
  const summarize = (depId: string): string => {
    const dep = store.getTask(depId)
    if (!dep) return `- ${depId}: (task record missing)`
    const delivery = store.latestDelivery(depId)
    const line = `- ${dep.id} "${dep.title}" [${dep.state}] — ${delivery ? delivery.artifact.summary : 'no delivery recorded'}`
    return line + parts(delivery, '  ', new Set())
  }
  let budget = DEP_TOTAL_MAX_CHARS
  return task.deps.map((depId) => {
    const entry = summarize(depId)
    if (entry.length <= budget) {
      budget -= entry.length
      return entry
    }
    const kept = entry.slice(0, Math.max(0, budget))
    budget = 0
    return `${kept}\n  [dependency content truncated: the ${DEP_TOTAL_MAX_CHARS}-character budget for dependencies in one prompt is used up]`
  })
}

/** Largest delay Node's setTimeout honors; anything above is clamped to 1 ms. */
const MAX_TIMEOUT_DELAY_MS = 2 ** 31 - 1

/**
 * Worker-level timeout backstop (role-catalog.md §3.2 [Implemented — v0.3]):
 * arm a worker-owned timer at `timeoutMs + overheadMs + graceMs` that aborts
 * the runner through the shared controller, so a runner that ignores
 * `timeoutMs` (e.g. mock) can never run unbounded. `overheadMs` is the
 * runner's declared worst-case non-execution overhead (Runner.overheadMs —
 * session setup, kill headroom, teardown; herder declares 120 s, claude and
 * mock declare nothing), and the grace sits on top of that budget: together
 * they let runner-native enforcement win when it works — the claude runner's
 * own timer fires at timeoutMs and keeps its documented `failed` outcome, and
 * herder's exit-4 timeout-release (which refunds the attempt by design)
 * returns inside its declared overhead budget. When the backstop DOES fire,
 * whatever the runner produces afterwards — a rejection, a late outcome, or a
 * release request — is superseded by a `failed` outcome noting the backstop
 * (a release here would refund the attempt and requeue a task whose runner
 * ignores timeouts, i.e. unbounded retry of an unbounded run). An abort from
 * elsewhere (lease lost, shutdown) propagates unchanged. The delay is clamped
 * to the 32-bit setTimeout max (a larger delay would be clamped to 1 ms by
 * Node, firing the backstop instantly), and the timer is only armed after
 * `run(ctx)` has been invoked successfully — a synchronous throw propagates
 * with no timer left behind.
 */
export async function runWithBackstop(
  run: (ctx: RunContext) => Promise<RunResult>,
  ctx: RunContext,
  abort: AbortController,
  overheadMs = 0,
  graceMs: number = BACKSTOP_GRACE_MS
): Promise<RunResult> {
  // invoke the runner FIRST: if run throws synchronously, the error propagates
  // before any timer exists, so nothing leaks or fires a spurious later abort
  const running = run(ctx)
  // a runner settling (or rejecting) only after the backstop already won the
  // race must not surface as an unhandled rejection
  running.catch(() => {})

  const delay = Math.min(ctx.timeoutMs + overheadMs + graceMs, MAX_TIMEOUT_DELAY_MS)
  let timer: ReturnType<typeof setTimeout> | undefined
  const backstop = new Promise<RunResult>((resolve) => {
    timer = setTimeout(() => {
      const notes = `worker backstop timeout after ${delay}ms`
      // resolve BEFORE aborting: the backstop outcome deterministically wins
      // the race (a cooperating runner's abort rejection settles synchronously
      // inside abort()), and a runner whose promise NEVER settles cannot wedge
      // the worker either
      resolve({ outcome: { status: 'failed', notes } })
      abort.abort(new Error(notes))
    }, delay)
  })
  try {
    return await Promise.race([running, backstop])
  } finally {
    clearTimeout(timer)
  }
}

export interface WorkerOptions {
  config: MaopConfig
  store: Store
  catalog: Catalog
  /** Roles this worker is willing to run (validated against the catalog). */
  roles: string[]
  runner?: RunnerKind
  id?: string
  name?: string
  leaseMs?: number
  /**
   * Exit the run loop (resolving run(), so the process exits 0) after this
   * many ms without a successful claim. The clock resets on every claim.
   * Unset: poll until stop(). Used by the pool (--idle-exit) so idle stop is
   * the worker's own decision — nothing ever SIGTERMs a possibly-busy worker.
   */
  idleExitMs?: number
  /**
   * Projects this worker serves (registered on its workers row; claims are
   * bounded by the set). Default: [config.project].
   */
  projects?: string[]
  /**
   * Serve every active (non-archived) registered project, re-read from the
   * registry on each poll, instead of a fixed list: a project created or
   * unarchived after the worker started is served at once, and an archived
   * one is dropped. Pool workers run this way (`--projects @active`).
   */
  followActiveProjects?: boolean
}

/**
 * Pull-based worker harness: claim → load role → prepare workspace → run →
 * report a structured outcome through the fenced completeStep write. All
 * coordination goes through the shared record; the worker never talks to the
 * orchestrator directly.
 */
export class Worker {
  readonly id: string
  readonly agentId: string
  readonly name: string
  readonly runnerKind: RunnerKind

  private readonly config: MaopConfig
  private readonly store: Store
  private readonly catalog: Catalog
  private readonly requestedRoles: string[]
  private readonly leaseMs: number
  private readonly idleExitMs: number | undefined
  private projects: string[]
  private readonly followActiveProjects: boolean
  private registeredProjects = ''
  private readonly runner: Runner
  private readonly warnedMissingRoles = new Set<string>()

  private stopped = false
  private wake: (() => void) | null = null
  private active: { token: string; abort: AbortController } | null = null

  constructor(opts: WorkerOptions) {
    this.config = opts.config
    this.store = opts.store
    this.catalog = opts.catalog
    this.requestedRoles = [...new Set(opts.roles)]
    this.runnerKind = opts.runner ?? 'mock'
    this.runner = createRunner(this.runnerKind)
    this.id = opts.id ?? 'w-' + randomBytes(3).toString('hex')
    this.agentId = 'agent:' + this.id
    this.name = opts.name ?? this.id
    this.leaseMs = opts.leaseMs ?? opts.config.leaseMs
    this.idleExitMs = opts.idleExitMs
    const projects = [...new Set((opts.projects ?? []).map((p) => p.trim()).filter(Boolean))]
    this.projects = projects.length ? projects : [opts.config.project]
    this.followActiveProjects = opts.followActiveProjects ?? false
    if (this.followActiveProjects) this.projects = this.activeProjects()
  }

  private activeProjects(): string[] {
    return this.store.projects.list().map((p) => p.id)
  }

  /** Register (or refresh) this worker's row with its current project set. */
  private register(): void {
    const roleVersions: Record<string, string> = {}
    for (const role of this.eligibleRoles()) {
      const pinned = this.catalog.getRole(role)
      if (pinned) roleVersions[role] = pinned.version
    }
    this.store.upsertWorker({
      id: this.agentId,
      name: this.name,
      roles: this.requestedRoles,
      runner: this.runnerKind,
      // followsActiveProjects tells the pool this worker re-reads the registry each poll
      meta: { roleVersions, ...(this.followActiveProjects ? { followsActiveProjects: true } : {}) },
      // project-membership guard (authority.md §3.3): registering the served
      // project(s) bounds every later claim by this agentId to that set
      projects: this.projects,
    })
    this.registeredProjects = this.projects.join(',')
  }

  /** In follow mode, pick up registry changes and re-register when the set moved. */
  private refreshProjects(): void {
    if (!this.followActiveProjects) return
    this.projects = this.activeProjects()
    const key = this.projects.join(',')
    if (key !== this.registeredProjects) {
      this.log(`now serving projects: ${key || '(none)'}`)
      this.register()
    }
  }

  /** Roles we can actually serve right now: requested ∩ catalog (planner always eligible). */
  private eligibleRoles(): string[] {
    const out: string[] = []
    for (const role of this.requestedRoles) {
      if (role === PLANNER_ROLE || this.catalog.getRole(role)) {
        out.push(role)
      } else if (!this.warnedMissingRoles.has(role)) {
        this.warnedMissingRoles.add(role)
        this.log(`requested role "${role}" is not in the catalog — dropping it`)
      }
    }
    return out
  }

  /**
   * One watcher pass: claim and fully process at most one step.
   * Returns true when work was found (the loop should poll again immediately).
   */
  async tick(): Promise<boolean> {
    const roles = this.eligibleRoles()
    if (roles.length === 0) return false
    this.refreshProjects()
    // no active project to serve: an empty registered set would otherwise mean "unrestricted"
    if (this.projects.length === 0) return false

    const roleVersions: Record<string, string> = {}
    for (const role of roles) {
      const pinned = this.catalog.getRole(role)
      if (pinned) roleVersions[role] = pinned.version
    }

    const assignment = this.store.claimNext({
      agentId: this.agentId,
      roles,
      roleVersions,
      // deployment flag (authority.md §4.3): a granted waiver is recorded on
      // the claim.created event as selfVerifyWaived by the store
      allowSelfVerify: this.config.allowSelfVerify,
      leaseMs: this.leaseMs,
      // one project: name it; several: the registered set bounds the claim
      project: this.projects.length === 1 ? this.projects[0] : undefined,
    })
    if (!assignment) return false

    const { claim, task } = assignment
    const token = claim.token

    // Readiness (principle: record the blocker and release — don't burn the attempt)
    const role = this.catalog.getRole(claim.role)
    if (!role) {
      this.store.releaseClaim(token, this.agentId, 'role not in catalog')
      this.log(`released claim on ${task.id}: role "${claim.role}" not in catalog`)
      return false
    }

    const abort = new AbortController()
    this.active = { token, abort }

    // Fencing: renew the lease at leaseMs/3; losing it means a replacement
    // may already be working — stop immediately (principle 8). Started BEFORE
    // workspace prep: a slow clone must not let the lease lapse.
    // The workers row beats on its own, faster timer so a busy worker is not
    // marked offline mid-run.
    const liveness = setInterval(() => {
      try {
        this.store.heartbeatWorker(this.agentId)
      } catch (err) {
        this.log(`worker heartbeat error (will retry): ${String(err)}`)
      }
    }, WORKER_HEARTBEAT_MS)
    const heartbeat: ReturnType<typeof setInterval> = setInterval(() => {
      try {
        if (!this.store.heartbeatClaim(token, this.leaseMs)) {
          this.log(`lease lost on ${task.id} — aborting run`)
          abort.abort(new Error('claim lease lost'))
          clearInterval(heartbeat)
        }
      } catch (err) {
        // transient store error (e.g. SQLITE_BUSY): keep the run alive and retry
        // on the next tick — only a definitive "claim not active" aborts.
        this.log(`heartbeat error on ${task.id} (will retry): ${String(err)}`)
      }
    }, Math.max(1000, Math.floor(this.leaseMs / 3)))

    try {
      // Everything up to and including the runner is one failure domain: a
      // setup or runner error maps to a 'failed' outcome. The fenced
      // completeStep write is OUTSIDE this try — an error while REPORTING must
      // never be converted into a second, fabricated 'failed' outcome that
      // overwrites real work (see completeStepWithRetry).
      let outcome: WorkerOutcome
      let releaseReason: string | null = null
      let sessionId: string | undefined
      try {
        // A code delivery is verified in a clean checkout at its recorded commit,
        // never the branch tip; setup fails (and the attempt retries) when that
        // commit is unavailable. Inline text is verified from the stored content.
        const verifying = claim.step === 'verify' ? this.store.latestDelivery(task.id) : undefined
        // A task in a repository project works in a clone of the project's
        // hub, on its own branch from the pinned base, with its prerequisites'
        // verified commits merged in (hub.ts); everything else as before.
        const project = claim.step === 'execute' ? this.store.git.repoProject(task) : null
        let projectWs: ProjectWorkspace | null = null
        let workspaceDir: string
        if (verifying?.artifact.kind === 'git') {
          workspaceDir = await prepareVerifyWorkspace(task, verifying, this.config)
        } else if (project) {
          projectWs = await prepareProjectWorkspace(this.store, task, project, this.config, {
            mergePrerequisites: claim.role !== PLANNER_ROLE,
            actor: this.agentId,
          })
          workspaceDir = projectWs.dir
        } else {
          workspaceDir = await prepareWorkspace(task, this.config)
        }

        try {
          await installSkillsIntoWorkspace(role.config, this.config.catalogDir, workspaceDir)
        } catch (err) {
          // non-fatal: the role can usually work without its skills installed
          this.log(`skill install failed for ${task.id}: ${String(err)}`)
        }

          const extras: PromptExtras = {}
        const depSummaries = dependencySummaries(this.store, task)
        if (depSummaries.length) extras.depSummaries = depSummaries
        if (projectWs) extras.workspaceNotes = projectWs.notes
        if (claim.step === 'execute' && claim.role === PLANNER_ROLE) {
          const planning = this.config.planning ?? { maxDepth: 3, maxTasksPerIntake: 40, maxPlanningRounds: 3 }
          extras.planningBudget = {
            depth: this.store.depthOf(task),
            maxDepth: planning.maxDepth,
            tasksUsed: this.store.descendants(this.store.rootOf(task.id).id).length,
            maxTasksPerIntake: planning.maxTasksPerIntake,
          }
          extras.planFeedback = this.store
            .listEvents({ taskId: task.id, limit: 500 })
            .filter((e) => e.type === 'note' && /^plan rejected|^outcome rejected/.test(String(e.data['text'])))
            .map((e) => String(e.data['text']))
            .slice(-3)
          const stopped = this.store.listPlans(task.id).filter((p) => p.status === 'stopped' && p.revision === task.revision).at(-1)
          if (stopped?.stopReason) extras.planFeedback.push(stopped.stopReason)
          extras.existingChildren = this.store
            .listTasks({ parentId: task.id, limit: 2000 })
            .map((c) => ({ key: c.planKey ?? c.title, title: c.title, state: c.state }))
          extras.availableRoles = this.catalog
            .listRoles()
            .filter((r) => r.config.name !== PLANNER_ROLE)
            .map((r) => ({ name: r.config.name, description: r.config.description }))
        }
        if (claim.step === 'verify') {
          extras.isParent = this.store.listTasks({ parentId: task.id, limit: 1 }).length > 0
          extras.deliveryToVerify = this.store.latestDelivery(task.id)
        }
        if (claim.attempt > 1) {
          extras.priorDeliveries = this.store.listDeliveries(task.id)
          extras.priorVerifications = this.store.listVerifications(task.id)
        }

        const prompt = buildPrompt(assignment, role, extras)
        const systemPromptAppend = buildSystemPromptAppend(role)

        // The backstop wraps EVERY runner (role-catalog.md §3.2): runner-native
        // timeout enforcement fires first where it exists; a runner is aborted
        // at timeoutMs + its declared overhead + grace.
        // Prerequisites whose verified commits conflict: the run does not
        // start, and the task is blocked naming them (never retried blindly).
        const prerequisiteConflict = projectWs?.conflict
        const result = prerequisiteConflict
          ? {
              outcome: {
                status: 'blocked' as const,
                blocker: {
                  reason: prerequisiteConflict.message,
                  needs: `prerequisites whose verified commits do not change the same lines (${prerequisiteConflict.files.join(', ')})`,
                  ownerHint: task.owner || undefined,
                },
                usage: { runner: this.runnerKind },
              },
            }
          : await runWithBackstop(
          (c) => this.runner.run(c),
          {
            assignment,
            role,
            workspaceDir,
            prompt,
            systemPromptAppend,
            timeoutMs: Math.max(1, Math.round(role.config.timeoutMinutes * 60_000)),
            signal: abort.signal,
            onSession: (sid) => {
              sessionId = sid
              this.store.setClaimSession(token, sid)
            },
          },
          abort,
          this.runner.overheadMs ?? 0
        )
        if (result.release) {
          releaseReason = result.reason
          sessionId = result.sessionId ?? sessionId
          outcome = { status: 'failed', notes: result.reason } // never reported; releaseClaim below
        } else {
          outcome = result.outcome
          sessionId = result.sessionId ?? sessionId
        }
        // Project code: the delivered commit is saved to the hub BEFORE the
        // delivery is recorded, so it never exists only in this workspace.
        if (projectWs && releaseReason == null && outcome.status === 'delivered' && outcome.artifact?.kind === 'git' && outcome.artifact.commit) {
          try {
            const sha = await saveToHub(projectWs.dir, projectWs.hub, outcome.artifact.commit, projectWs.branch)
            outcome = {
              ...outcome,
              artifact: { ...outcome.artifact, commit: sha, repo: projectWs.project.path!, branch: projectWs.branch, base: projectWs.base },
            }
          } catch (err) {
            outcome = { status: 'failed', notes: `the delivered commit could not be saved to the project hub, so the delivery was not recorded: ${String(err).slice(0, 1500)}` }
          }
        }
      } catch (err) {
        // workspace/setup/runner failure: report through the fenced write so
        // the store's retry/backoff (or final failure) handles it
        outcome = { status: 'failed', notes: String(err).slice(0, 2000) }
      }

      if (sessionId) this.store.setClaimSession(token, sessionId)

      if (releaseReason != null) {
        // The runner asked for a release (e.g. herder timeout): the task
        // requeues without consuming an attempt (store.releaseClaim).
        const released = this.store.releaseClaim(token, this.agentId, releaseReason)
        this.log(
          released
            ? `released claim on ${task.id}: ${releaseReason}`
            : `release requested on ${task.id} (${releaseReason}) but the claim was no longer active`
        )
        return true
      }

      // An outcome the store would refuse becomes a failed outcome naming why
      // (retried now, not after the lease runs out); plans name catalog roles.
      outcome = checkOutcome(outcome, this.catalog, claim.role === PLANNER_ROLE && claim.step === 'execute')
      if (outcome.status === 'failed' && outcome.notes?.startsWith('outcome rejected:')) {
        this.store.appendNote(task.id, this.agentId, outcome.notes)
      }

      // Provenance fallback: even if the runner forgot to tag usage, the run
      // row still says which runner produced it (runner-set fields win).
      outcome.usage = { runner: this.runnerKind, ...outcome.usage }

      const completed = await this.completeStepWithRetry(token, outcome)
      if (completed.ok) {
        this.log(`${task.id} ${claim.step} → ${completed.transition} (attempt ${claim.attempt})`)
      } else {
        // The lease was lost: results from stale workers must be dropped (principle 8).
        this.log(`discarding outcome for ${task.id}: ${completed.reason}${completed.detail ? ` (${completed.detail})` : ''}`)
      }
      return true
    } finally {
      clearInterval(heartbeat)
      clearInterval(liveness)
      this.active = null
    }
  }

  /**
   * The fenced write, with a short retry for TRANSIENT store errors
   * (SQLITE_BUSY and friends). The claim is still active across retries, so
   * re-submitting the SAME outcome is safe and fenced. If the store still
   * throws after the retries, the error propagates — we must NOT fabricate a
   * 'failed' outcome in its place (that would record delivered work as a
   * failure); the lease reaper requeues the task instead.
   */
  private async completeStepWithRetry(token: string, outcome: WorkerOutcome) {
    const attempts = 3
    for (let i = 1; ; i += 1) {
      try {
        return this.store.completeStep(token, outcome, this.agentId, { planning: this.config.planning })
      } catch (err) {
        if (i >= attempts) throw err
        this.log(`completeStep attempt ${i}/${attempts} threw (${String(err)}) — retrying`)
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }

  /** Register, then poll the shared record until stop() is called. */
  async run(): Promise<void> {
    // Registered so the pool can judge this worker with the same claim-time
    // rules claimNext applies (packages/core/src/eligibility.ts).
    this.register()

    // Graceful shutdown: the first SIGTERM/SIGINT only sets the stopping flag
    // — no new claims; a run in progress finishes and completes its fenced
    // write (aborting it would discard real work the lease still fences), the
    // loop falls out, the finally marks the worker offline, and run() resolves
    // so the process exits 0. A second signal force-exits 130; the lease
    // reaper then requeues whatever was in flight from its checkpoint.
    let signalled = false
    const onSignal = (signal: NodeJS.Signals) => {
      if (signalled) {
        this.log(`${signal} again — forcing exit`)
        process.exit(130)
      }
      signalled = true
      this.log(`${signal} — no new claims; finishing current work, then exiting (signal again to force)`)
      this.stop()
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
      let lastClaimAt = Date.now()
      while (!this.stopped) {
        this.store.heartbeatWorker(this.agentId)
        let found = false
        try {
          found = await this.tick()
        } catch (err) {
          this.log(`tick failed: ${String(err)}`)
        }
        if (this.stopped) break
        if (found) {
          lastClaimAt = Date.now()
        } else if (this.idleExitMs != null && Date.now() - lastClaimAt > this.idleExitMs) {
          this.log(`no claims for ${Date.now() - lastClaimAt}ms (--idle-exit ${this.idleExitMs}ms) — exiting`)
          break
        }
        await this.sleep(found ? 100 : this.config.pollMs)
      }
    } finally {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
      this.store.markWorkerOffline(this.agentId, this.agentId)
    }
  }

  stop(): void {
    this.stopped = true
    this.wake?.()
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null
        resolve()
      }, ms)
      this.wake = () => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
    })
  }

  private log(message: string): void {
    console.log(`[worker ${this.id}] ${message}`)
  }
}
