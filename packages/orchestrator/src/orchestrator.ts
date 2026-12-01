/**
 * The orchestrator: one deterministic watcher pass over the shared record
 * (guiding principle 2), plus the HTTP API + dashboard server.
 *
 * tick() maps to docs/guiding-principles.md §"Route the assignment":
 *   a. reapExpiredClaims        — "Retries preserve progress" (principle 8):
 *                                 expire stale leases, requeue with checkpoints kept.
 *   b. intake notes             — "Requests missing any of these stay in intake
 *                                 until clarified": record once what is missing.
 *   c. tasked routing           — row 1 "Clear scope, a valid role" → ready;
 *                                 row 2 "A missing role …" → planning;
 *                                 row 3 "no eligible runtime currently available"
 *                                 → still ready, capability blocker recorded.
 *   d. planning + unmet deps    — the planner can plan while deps run; no action.
 *   e. verified → presentation  — principle 7: presentation is its own recorded
 *                                 event; auto-closes unless the task requires ack.
 *   f. worker liveness          — workers whose heartbeat went stale are marked
 *                                 offline so routing sees real availability.
 *   g. delivered stall notes    — authority.md §4.3: a delivered task whose
 *                                 only online verifyRole holder is its own
 *                                 deliverer cannot be verify-claimed (claimNext
 *                                 refuses self-verification); record why, once.
 *   h. blocked revisits         — deliberately out of v0.1.
 */
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import type { Catalog } from '@maop/catalog'
import { describeGaps, explainWaiting, workerClaimant, type MaopConfig, type Store, type Task } from '@maop/core'
import { createApp } from './api.ts'
import { WorkerPool } from './pool.ts'
import { RetentionLoop } from './retention.ts'
import { ProjectDelivery } from './delivery.ts'
import { RoleApprovals } from './role-approvals.ts'

// MAOP repo root (orchestrator/src → ../../..): where node_modules/.bin/tsx
// and packages/harness/src/main.ts live for pool-spawned workers.
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

const WORKER_OFFLINE_MS = 30_000
const ACTOR = 'orchestrator'

export interface OrchestratorOptions {
  config: MaopConfig
  store: Store
  catalog: Catalog
}

export class Orchestrator {
  private readonly config: MaopConfig
  private readonly store: Store
  private readonly catalog: Catalog
  private readonly roleApprovals: RoleApprovals
  /** Project code delivery: integration, publication and result actions (async Git work, delivery.ts). */
  readonly delivery: ProjectDelivery

  // Advisory de-duplication only: correctness never depends on these sets.
  // After a restart the worst case is one repeated 'note' event.
  private readonly notedIntake = new Set<string>()
  private readonly notedCapability = new Set<string>()
  private readonly notedPinMismatch = new Set<string>()
  private readonly notedVerifyStall = new Set<string>()
  private readonly notedVersionUnreported = new Set<string>()

  constructor(opts: OrchestratorOptions) {
    this.config = opts.config
    this.store = opts.store
    this.catalog = opts.catalog
    this.roleApprovals = new RoleApprovals(opts.store, opts.catalog, opts.config.catalogDir)
    this.delivery = new ProjectDelivery({ store: opts.store, config: opts.config })
  }

  /** One deterministic, idempotent pass over the shared record. */
  tick(): void {
    const store = this.store

    // a. expire stale claims; tasks requeue with their checkpoints preserved
    store.reapExpiredClaims(ACTOR)

    // a2. the handoff contract (core/handoff.ts): hold queued work whose
    // handoff is incomplete before any worker can claim it, and block
    // delivered work with no recorded criteria until its owner confirms them
    store.holdIncompleteHandoffs(ACTOR)

    // a3. a pinned role that changed waits for the owner's approval: ask in the
    // decision inbox, apply approvals, withdraw questions that no longer apply
    this.roleApprovals.tick()

    // b. intake: tasks only leave via revise; record once what is missing
    for (const task of store.listTasks({ state: 'intake' })) {
      if (this.notedIntake.has(task.id)) continue
      this.notedIntake.add(task.id)
      const gaps = store.handoffGaps(task)
      store.appendNote(
        task.id,
        ACTOR,
        gaps.length
          ? `In intake: ${describeGaps(gaps)}. ${gaps[0]!.resolver} can resolve it. Next: ${gaps[0]!.nextAction}`
          : `In intake: the handoff is complete; release it with 'maop task release ${task.id}' (or Release in the dashboard).`
      )
    }

    // c. route 'tasked' work per the routing table
    for (const task of store.listTasks({ state: 'tasked' })) {
      // A planned parent whose child can no longer finish would wait forever:
      // say so, whichever way it closes.
      if (task.closing) {
        const dead = task.deps
          .map((d) => store.getTask(d))
          .find((d) => d && (d.state === 'failed' || d.state === 'canceled' || d.state === 'superseded'))
        if (dead) {
          store.transition(task.id, ['tasked'], 'blocked', ACTOR, {
            blockedReason:
              dead.parentId === task.id
                ? `Child '${dead.title}' is ${dead.state} and can no longer finish: replace it under a new key, or omit it, with maop task replan ${task.id}`
                : `Dependency '${dead.title}' is ${dead.state} and can no longer finish: revise this task's deps (maop task revise ${task.id})`,
            data: { reason: 'child_cannot_finish', childId: dead.id },
          })
          continue
        }
      }
      // An assemble parent has no role by design: MAOP closes it once every
      // child is verified, and it is never sent back to planning by routing.
      if (task.closing === 'assemble') {
        if (store.depsSatisfied(task)) store.assembleParent(task.id, ACTOR)
        continue
      }
      const role = task.role ? this.catalog.getRole(task.role) : undefined
      // Deps gate only the tasked→ready path: a task without a valid role goes
      // to planning immediately — the planner can plan while deps run.
      if (task.role && role && !store.depsSatisfied(task)) continue
      if (task.role && role) {
        // Principle 5: a pinned role gates dispatch on the approved version.
        // A pin that exists but no longer matches the catalog's current
        // content-hash version means the role was edited after approval —
        // hold the task in 'tasked' until someone re-approves with
        // `maop roles pin <name>`. No pin = unpinned = unrestricted.
        const pin = store.getRolePin(task.role)
        if (pin && pin.version !== role.version) {
          this.notePinMismatch(task, task.role, role.version, pin.version)
          continue
        }
        if (store.transition(task.id, ['tasked'], 'ready', ACTOR, { data: { role: task.role, roleVersion: role.version } })) {
          this.noteCapabilityBlocker(task, task.role)
        }
      } else {
        const reason = task.role ? `unknown role: ${task.role}` : 'missing role'
        store.transition(task.id, ['tasked'], 'planning', ACTOR, { data: { reason } })
      }
    }

    // d. 'planning' with unmet deps: the planner can plan while deps run — no action

    // e. verified → presented (auto-closes to done unless requiresAck)
    for (const task of store.listTasks({ state: 'verified' })) {
      store.recordPresentation(task.id, ACTOR)
    }

    // f. mark workers with stale heartbeats offline
    const cutoff = Date.now() - WORKER_OFFLINE_MS
    for (const worker of store.listWorkers()) {
      if (worker.status === 'online' && Date.parse(worker.heartbeatAt) < cutoff) {
        store.markWorkerOffline(worker.id, ACTOR)
      }
    }

    // g. delivered tasks with no independent verifier online: surface the stall
    // (runs after f so this tick's stale-heartbeat workers already read offline)
    for (const task of store.listTasks({ state: 'delivered' })) {
      this.noteVerifyStall(task)
    }

    // i. claimable work that waits only on workers unable to report a pinned
    // role's version: say so on the task, once per set of such workers
    const online = store
      .listWorkers()
      .filter((w) => w.status === 'online')
      .map((w) => workerClaimant(w, this.config.allowSelfVerify))
    if (online.length) {
      for (const item of store.demandSummary().items) {
        const waiting = explainWaiting(item, online)
        if (!waiting) continue
        const key = `${item.taskId}:${item.step}:${waiting.workers.join(',')}`
        if (this.notedVersionUnreported.has(key)) continue
        this.notedVersionUnreported.add(key)
        store.appendNote(
          item.taskId,
          ACTOR,
          `${waiting.message}: ${waiting.workers.join(', ')} cannot claim the ${item.step} step because role ${item.role} ` +
            `is pinned and the worker reports no version for it. Restart it on the current harness, or upgrade it.`
        )
      }
    }

    // h. blocked tasks with a recorded revisitAt: deliberately out of v0.1
  }

  /** Pin gate: the role was edited after its version was approved — record why dispatch is held. */
  private notePinMismatch(task: Task, roleName: string, current: string, pinned: string): void {
    const key = `${task.id}:${roleName}`
    if (this.notedPinMismatch.has(key)) return
    this.notedPinMismatch.add(key)
    this.store.appendNote(
      task.id,
      ACTOR,
      `role ${roleName} version ${current} is not the approved pinned version ${pinned}. ` +
        `The task stays in 'tasked' until you approve the current version: in Decisions (Needs you), or with 'maop roles pin ${roleName}'.`
    )
  }

  /**
   * Passive observation for authority.md §4.3: a delivered task can only leave
   * 'delivered' via a verify claim, and claimNext refuses to grant one to the
   * agent that recorded the latest delivery. When the only online holder(s) of
   * the task's verifyRole are that deliverer — or there are none — the task is
   * stalled; record why, once per task. The check is role- and identity-aware
   * only (registered roles, worker liveness, the latest delivery's createdBy):
   * it does not consider role pins or project membership, so a worker it
   * counts as independent may still be unable to claim for other reasons.
   * Advisory and de-duplicated like the other notes; correctness never
   * depends on the set.
   */
  private noteVerifyStall(task: Task): void {
    if (this.notedVerifyStall.has(task.id)) return
    const candidates = this.store
      .listWorkers()
      .filter((w) => w.status === 'online' && w.roles.includes(task.verifyRole))
    const deliverer = this.store.latestDelivery(task.id)?.createdBy
    if (candidates.some((w) => w.id !== deliverer)) return // independent verifier online: no stall
    const selfOnly = candidates.length > 0 // every online candidate is the deliverer
    // Under the deployment waiver the deliverer itself may claim verify, so a
    // deliverer-only roster is not a stall.
    if (selfOnly && this.config.allowSelfVerify) return
    this.notedVerifyStall.add(task.id)
    this.store.appendNote(
      task.id,
      ACTOR,
      `Verification stalled: no independent verifier online for role ${task.verifyRole}.` +
        (selfOnly
          ? ` The only online worker holding the role (${deliverer}) recorded the latest delivery, and claimNext refuses self-verification.`
          : '') +
        ` The task stays queued in delivered.`
    )
  }

  /** Routing table row 3: valid assignment, no eligible runtime — record the blocker, keep it queued. */
  private noteCapabilityBlocker(task: Task, roleName: string): void {
    const key = `${task.id}:${roleName}`
    if (this.notedCapability.has(key)) return
    const online = this.store
      .listWorkers()
      .some((w) => w.status === 'online' && w.roles.includes(roleName))
    if (online) return
    this.notedCapability.add(key)
    this.store.appendNote(
      task.id,
      ACTOR,
      `Capability blocker: no online worker for role ${roleName}. The task stays queued in ready.`
    )
  }

  /**
   * Start the watcher interval and the HTTP server (API, SSE, dashboard).
   * `ready` resolves once the server is actually listening; a bind failure
   * (e.g. the port is busy) prints a one-line message and exits instead.
   */
  start(): { stop(): Promise<void>; ready: Promise<void>; port(): number | null } {
    const runTick = (): void => {
      try {
        this.tick()
      } catch (err) {
        console.error('[maop] tick failed:', err instanceof Error ? err.message : err)
      }
    }
    runTick()
    const timer = setInterval(runTick, this.config.pollMs)
    // Worker pool (v0.3): its own interval so a slow spawn pass never delays
    // routing; each tick is cheap and exception-wrapped like runTick.
    let pool: WorkerPool | undefined
    let poolTimer: NodeJS.Timeout | undefined
    if (this.config.pool.enabled) {
      pool = new WorkerPool({ config: this.config, store: this.store, catalog: this.catalog, repoRoot: REPO_ROOT })
      const runPoolTick = (): void => {
        try {
          pool!.tick()
        } catch (err) {
          console.error('[maop] pool tick failed:', err instanceof Error ? err.message : err)
        }
      }
      runPoolTick()
      poolTimer = setInterval(runPoolTick, this.config.pollMs)
    }
    // Retention (retention.ts): at start, then hourly; a no-op unless the owner set days.
    const retention = new RetentionLoop({ store: this.store, workspacesDir: this.config.workspacesDir, dbPath: this.config.dbPath })
    retention.start()
    // Project code delivery runs Git, so it is async and on its own interval;
    // ProjectDelivery serializes its passes, so a slow merge never overlaps the next.
    const runDeliveryTick = (): void => {
      this.delivery.tick().catch((err) => console.error('[maop] delivery tick failed:', err instanceof Error ? err.message : err))
    }
    runDeliveryTick()
    const deliveryTimer = setInterval(runDeliveryTick, this.config.pollMs)
    const app = createApp({ config: this.config, store: this.store, catalog: this.catalog, pool, delivery: this.delivery })
    const server = serve({ fetch: app.fetch, port: this.config.port, hostname: '127.0.0.1' })
    // listen() fails asynchronously, so without a handler a busy port becomes
    // an unhandled 'error' event and a raw stack trace — against the CLI
    // contract ("expected failures ... never a stack trace").
    const ready = new Promise<void>((resolve) => {
      server.on('listening', resolve)
    })
    server.on('error', (err: NodeJS.ErrnoException) => {
      clearInterval(timer)
      clearInterval(deliveryTimer)
      if (poolTimer) clearInterval(poolTimer)
      void retention.stop()
      // Children do not die with the parent. stop() SIGTERMs them all before
      // its first await, so the unawaited call still delivers the signals;
      // the orphaned children finish their current attempt and exit on their
      // own while this process exits immediately.
      void pool?.stop()
      if (err.code === 'EADDRINUSE') {
        console.error(
          `maop: port ${this.config.port} is already in use (is another orchestrator running?). ` +
            `Stop it, or change "port" in maop.config.json.`
        )
      } else {
        console.error(`maop: orchestrator server failed: ${err.message}`)
      }
      process.exit(1)
    })
    return {
      stop: async () => {
        clearInterval(timer)
        clearInterval(deliveryTimer)
        if (poolTimer) clearInterval(poolTimer)
        await retention.stop()
        await this.delivery.idle()
        // Await the pool's drain (SIGTERM, grace, SIGKILL stragglers) so the
        // caller can close the store only after every child-exit audit row
        // has been written.
        await pool?.stop()
        // server.close() alone stops accepting but leaves open connections up,
        // and a dashboard's event stream never ends by itself: it would keep
        // reading the store after the caller closes it. Drop them, and resolve
        // only once the server is fully closed.
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          if ('closeAllConnections' in server) server.closeAllConnections()
        })
      },
      ready,
      /** The bound port once ready (config.port may be 0: any free port). */
      port: () => {
        const addr = server.address()
        return addr && typeof addr === 'object' ? addr.port : null
      },
    }
  }
}
