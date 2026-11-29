import { randomBytes } from 'node:crypto'
import { installSkillsIntoWorkspace, type Catalog } from '@maop/catalog'
import { PLANNER_ROLE, type MaopConfig, type Store, type WorkerOutcome } from '@maop/core'
import { buildPrompt, buildSystemPromptAppend, type PromptExtras } from './prompt.ts'
import { createRunner, type Runner, type RunnerKind } from './runners/index.ts'
import { prepareWorkspace } from './workspace.ts'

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

    const roleVersions: Record<string, string> = {}
    for (const role of roles) {
      const pinned = this.catalog.getRole(role)
      if (pinned) roleVersions[role] = pinned.version
    }

    const assignment = this.store.claimNext({
      agentId: this.agentId,
      roles,
      roleVersions,
      leaseMs: this.leaseMs,
      project: this.config.project,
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
    // workspace prep: a slow clone must not let the lease lapse. The same tick
    // heartbeats the worker row so a busy worker is not marked offline mid-run.
    const heartbeat: ReturnType<typeof setInterval> = setInterval(() => {
      try {
        this.store.heartbeatWorker(this.agentId)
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
        const workspaceDir = await prepareWorkspace(task, this.config)

        try {
          await installSkillsIntoWorkspace(role.config, this.config.catalogDir, workspaceDir)
        } catch (err) {
          // non-fatal: the role can usually work without its skills installed
          this.log(`skill install failed for ${task.id}: ${String(err)}`)
        }

          const extras: PromptExtras = {}
        const depSummaries: string[] = []
        for (const depId of task.deps) {
          const dep = this.store.getTask(depId)
          if (!dep) {
            depSummaries.push(`- ${depId}: (task record missing)`)
            continue
          }
          const delivery = this.store.latestDelivery(depId)
          depSummaries.push(
            `- ${dep.id} "${dep.title}" [${dep.state}] — ${delivery ? delivery.artifact.summary : 'no delivery recorded'}`
          )
        }
        if (depSummaries.length) extras.depSummaries = depSummaries
        if (claim.step === 'verify') {
          extras.deliveryToVerify = this.store.latestDelivery(task.id)
        }
        if (claim.attempt > 1) {
          extras.priorDeliveries = this.store.listDeliveries(task.id)
          extras.priorVerifications = this.store.listVerifications(task.id)
        }

        const prompt = buildPrompt(assignment, role, extras)
        const systemPromptAppend = buildSystemPromptAppend(role)

        const result = await this.runner.run({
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
        })
        if (result.release) {
          releaseReason = result.reason
          sessionId = result.sessionId ?? sessionId
          outcome = { status: 'failed', notes: result.reason } // never reported; releaseClaim below
        } else {
          outcome = result.outcome
          sessionId = result.sessionId ?? sessionId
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
        return this.store.completeStep(token, outcome, this.agentId)
      } catch (err) {
        if (i >= attempts) throw err
        this.log(`completeStep attempt ${i}/${attempts} threw (${String(err)}) — retrying`)
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }

  /** Register, then poll the shared record until stop() is called. */
  async run(): Promise<void> {
    this.store.upsertWorker({
      id: this.agentId,
      name: this.name,
      roles: this.requestedRoles,
      runner: this.runnerKind,
    })

    const onSigint = () => {
      this.log('SIGINT — shutting down')
      const active = this.active
      this.stop()
      if (active) {
        active.abort.abort(new Error('worker shutdown'))
        this.store.releaseClaim(active.token, this.agentId, 'worker shutdown')
      }
      this.store.markWorkerOffline(this.agentId, this.agentId)
    }
    process.once('SIGINT', onSigint)

    try {
      while (!this.stopped) {
        this.store.heartbeatWorker(this.agentId)
        let found = false
        try {
          found = await this.tick()
        } catch (err) {
          this.log(`tick failed: ${String(err)}`)
        }
        if (this.stopped) break
        await this.sleep(found ? 100 : this.config.pollMs)
      }
    } finally {
      process.removeListener('SIGINT', onSigint)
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
