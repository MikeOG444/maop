/**
 * Worker pool (v0.3): when config.pool.enabled, the orchestrator starts with
 * zero workers and brings them online as the shared record's demand requires
 * (docs/spec — the project defines roles and limits; MAOP manages the workers
 * within them). The pool only ever SPAWNS: idle stop is the WORKER's job via
 * --idle-exit, so the pool never SIGTERMs a possibly-busy worker. pool.stop()
 * SIGTERMs its children only on orchestrator shutdown (with a bounded grace,
 * then SIGKILL — the lease reaper requeues whatever a killed worker left).
 *
 * POSIX only for v0.3: workers are spawned as `node_modules/.bin/tsx`, which
 * on Windows would need the `.cmd` shim and shell:true semantics.
 *
 * Every lifecycle step is appended to the shared record as a global audit row
 * (task_id null): pool.worker.started, pool.worker.stopped, pool.blocked.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import {
  claimEligibility,
  EVENT,
  workerClaimant,
  newId,
  nowIso,
  PLANNER_ROLE,
  type ClaimCandidate,
  type Claimant,
  type Eligibility,
  type MaopConfig,
  type Store,
} from '@maop/core'
import type { Catalog } from '@maop/catalog'

/** Actor recorded on the pool's audit events. */
const ACTOR = 'pool'

/** A nonzero exit this soon after spawn counts as a crash (consecutive-failure backoff). */
export const CRASH_WINDOW_MS = 10_000

/** Consecutive crashes before the pool records pool.blocked and stops spawning. */
export const CRASH_LIMIT = 3

/** While crash-blocked: how long after the block was (re)armed before one probe worker may spawn. */
export const PROBE_COOLDOWN_MS = 60_000

/** Each crashed probe doubles the cooldown, up to this cap. */
export const PROBE_COOLDOWN_MAX_MS = 15 * 60_000

/** Kept stderr tail per child, for the pool.blocked reason. */
const STDERR_TAIL_CHARS = 500

export interface WorkerPoolOptions {
  config: MaopConfig
  store: Store
  /** Needed to expand pool.roles 'all' into the catalog's role names. */
  catalog: Catalog
  /** MAOP repo root: <repoRoot>/node_modules/.bin/tsx runs <repoRoot>/packages/harness/src/main.ts. */
  repoRoot: string
  /**
   * Test seam: replaces node:child_process.spawn so the spawn-failure and
   * stop/drain paths are unit-testable without real processes.
   */
  spawnFn?: typeof spawn
}

export interface PoolStatus {
  enabled: boolean
  maxWorkers: number
  runner: string | null
  managed: { workerId: string; pid: number; startedAt: string }[]
  blocked: string | null
  /** 'static' blocks last until restart; 'crash' blocks retry via probe workers. */
  blockedKind: 'static' | 'crash' | null
  /** ISO time the next probe worker may spawn (crash blocks only), else null. */
  nextProbeAt: string | null
  /** Waiting work no worker can take, with what is missing in words a person can act on. */
  unservable: { taskId: string; title: string; step: string; role: string; missing: string }[]
}

export type PoolDecision = 'spawn' | 'probe' | 'wait' | `blocked-${string}`

/** Everything one spawn decision reads, as plain data. */
export interface PoolView {
  /** Claims claimNext could hand out right now (DemandSummary.items). */
  items: readonly ClaimCandidate[]
  /** Online workers, as the claim-time guards see them. */
  online: readonly Claimant[]
  /** Agents holding an active claim. */
  busyAgents: readonly string[]
  managedAlive: number
  maxWorkers: number
  /** The worker a spawn would start: pool.roles in this catalog, current versions, this project. */
  spawn: Claimant
}

export interface PoolPlan {
  action: PoolDecision
  /** Waiting work that no online worker and no worker the pool could start can take, and why. */
  unservable: { item: ClaimCandidate; why: Extract<Eligibility, { ok: false }> }[]
}

/**
 * Pure per-tick spawn decision (exported so the policy is testable without
 * processes).
 *
 * A worker is capacity for a job only if it is idle and claimNext would hand
 * it that job: the same role, pin, project and self-verification rules
 * (claimEligibility). Busy workers are not capacity: demand counts unclaimed
 * work only, so a busy worker's own job has already left it.
 *
 * Idle workers are matched to jobs one-to-one (maximum bipartite matching),
 * first to the jobs a newly spawned worker could NOT take, so a worker that is
 * the only fit for a job is kept for it. Every job left over that a spawned
 * worker could take needs one: pending children (alive, not yet online or
 * claiming) cover those first, then the pool spawns one worker, under the cap.
 * A pending child has delivered nothing, so it is an independent verifier.
 *
 * Leftover jobs no spawned worker could take, and that no online worker (idle
 * or busy) could ever take, are returned as unservable: spawning would not help.
 *
 * While blocked, the action is 'blocked-<reason>' — except that a crash-kind
 * block whose probe cooldown has elapsed (`probeDue`) returns 'probe' when an
 * unblocked pool would spawn: one trial worker whose survival clears the block.
 */
export function decidePoolAction(view: PoolView, blocked: string | null, probeDue = false): PoolPlan {
  const { items, online, managedAlive, maxWorkers, spawn } = view
  const busy = new Set(view.busyAgents)
  const idle = online.filter((w) => !busy.has(w.agentId))
  const fits = (w: Claimant, i: ClaimCandidate) => claimEligibility(i, w).ok
  const spawnable = items.map((i) => fits(spawn, i))

  // Kuhn's augmenting paths; augmenting never unmatches a matched job, so the
  // jobs claimed in the first pass stay claimed in the second.
  const jobOf = new Map<number, number>() // worker index -> job index
  const workerOf = new Map<number, number>() // job index -> worker index
  const augment = (w: number, seen: Set<number>, allowed: (j: number) => boolean): boolean => {
    for (let j = 0; j < items.length; j++) {
      if (seen.has(j) || !allowed(j) || !fits(idle[w]!, items[j]!)) continue
      seen.add(j)
      const holder = workerOf.get(j)
      if (holder === undefined || augment(holder, seen, allowed)) {
        jobOf.set(w, j)
        workerOf.set(j, w)
        return true
      }
    }
    return false
  }
  for (const pass of [(j: number) => !spawnable[j], () => true]) {
    for (let w = 0; w < idle.length; w++) if (!jobOf.has(w)) augment(w, new Set(), pass)
  }

  const registered = new Set([...online.map((w) => w.agentId), ...busy].filter((id) => id.startsWith('agent:pool-')))
  const pending = Math.max(0, managedAlive - registered.size)
  const leftover = items.map((_, j) => j).filter((j) => !workerOf.has(j))
  const needed = leftover.filter((j) => spawnable[j]).length
  const unservable = leftover
    .filter((j) => !spawnable[j] && !online.some((w) => fits(w, items[j]!)))
    .map((j) => {
      const why = claimEligibility(items[j]!, spawn)
      return { item: items[j]!, why: why as Extract<Eligibility, { ok: false }> }
    })

  const wouldSpawn = needed > pending && managedAlive < maxWorkers
  if (blocked !== null) {
    return { action: probeDue && wouldSpawn ? 'probe' : `blocked-${blocked}`, unservable }
  }
  return { action: wouldSpawn ? 'spawn' : 'wait', unservable }
}

/**
 * Crash-backoff state machine, separated from the process plumbing so it is
 * unit-testable with fake clocks (every method takes `nowMs` where time
 * matters). The pool owns the audit rows and the blocked-reason text; the
 * breaker owns only the counting:
 *
 *   CRASH_LIMIT consecutive crashes within CRASH_WINDOW_MS of spawn → blocked.
 *   While blocked, one probe may run once the cooldown (PROBE_COOLDOWN_MS)
 *   has elapsed. A probe crash re-arms the block with the cooldown doubled
 *   (capped at PROBE_COOLDOWN_MAX_MS). ANY worker surviving the crash window
 *   fully resets the breaker.
 */
export class CrashBreaker {
  private crashes = 0
  private cooldown = PROBE_COOLDOWN_MS
  private blockedAtMs: number | null = null
  private probeInFlight = false

  get isBlocked(): boolean {
    return this.blockedAtMs !== null
  }

  /** Current cooldown in ms (doubles per crashed probe, capped). */
  get cooldownMs(): number {
    return this.cooldown
  }

  /** ms timestamp when the next probe may spawn, or null when not crash-blocked. */
  nextProbeAtMs(): number | null {
    return this.blockedAtMs === null ? null : this.blockedAtMs + this.cooldown
  }

  /** True while blocked, no probe is already in flight, and the cooldown has elapsed. */
  probeDue(nowMs: number): boolean {
    return this.blockedAtMs !== null && !this.probeInFlight && nowMs >= this.blockedAtMs + this.cooldown
  }

  /** The pool is spawning the one probe worker this block allows. */
  beginProbe(): void {
    this.probeInFlight = true
  }

  /**
   * A child crashed within the crash window (nonzero exit, or the spawn itself
   * failed). Returns true when the breaker (re-)arms NOW — the caller records
   * pool.blocked. A crashed probe re-arms immediately with the cooldown
   * doubled; a probe whose block was already cleared by another survivor is
   * counted as an ordinary crash instead.
   */
  recordCrash(nowMs: number, wasProbe: boolean): boolean {
    if (wasProbe && this.probeInFlight) {
      this.probeInFlight = false
      this.cooldown = Math.min(this.cooldown * 2, PROBE_COOLDOWN_MAX_MS)
      this.blockedAtMs = nowMs
      return true
    }
    this.crashes += 1
    if (this.blockedAtMs === null && this.crashes >= CRASH_LIMIT) {
      this.blockedAtMs = nowMs
      return true
    }
    return false
  }

  /**
   * A probe exited 0 within the crash window: not a crash, but not proof of
   * recovery either — restart the cooldown clock without doubling.
   */
  recordProbeEarlyCleanExit(nowMs: number): void {
    if (!this.probeInFlight) return
    this.probeInFlight = false
    if (this.blockedAtMs !== null) this.blockedAtMs = nowMs
  }

  /** Any child survived past the crash window: full reset (counter, cooldown, block). */
  recordSurvival(): void {
    this.crashes = 0
    this.cooldown = PROBE_COOLDOWN_MS
    this.blockedAtMs = null
    this.probeInFlight = false
  }
}

interface ManagedChild {
  child: ChildProcess
  pid: number
  startedAt: string
  spawnedAtMs: number
  stderrTail: string
  /** The 'error' event's message when the spawn itself failed (no pid). */
  spawnError: string | null
  /** Spawned as the one trial worker a crash block allows. */
  isProbe: boolean
  /** Armed only for children whose spawn succeeded (null when the spawn failed). */
  surviveTimer: NodeJS.Timeout | null
}

export class WorkerPool {
  private readonly config: MaopConfig
  private readonly store: Store
  private readonly catalog: Catalog
  private readonly repoRoot: string
  private readonly spawnFn: typeof spawn

  private readonly managed = new Map<string, ManagedChild>()
  private readonly breaker = new CrashBreaker()
  private counter = 0
  private stopped = false
  private preflightDone = false
  private preflightOk = true
  /** Non-null → no spawning (except crash-block probes). 'static' blocks stay until restart. */
  private blockedReason: string | null = null
  private blockedKind: 'static' | 'crash' | null = null
  private unservable: PoolStatus['unservable'] = []
  /** taskId + explanation already noted on the record (advisory de-duplication). */
  private readonly notedUnservable = new Set<string>()

  constructor(opts: WorkerPoolOptions) {
    this.config = opts.config
    this.store = opts.store
    this.catalog = opts.catalog
    this.repoRoot = opts.repoRoot
    this.spawnFn = opts.spawnFn ?? spawn
    // the configured project is always a registered project, even before it has a task
    this.store.projects.registerLegacy(this.config.project)
    if (this.config.pool.enabled && !existsSync(this.tsxBin())) {
      this.block('static', `cannot start workers: ${this.tsxBin()} not found (run npm install in the MAOP repo)`)
    }
  }

  private tsxBin(): string {
    return join(this.repoRoot, 'node_modules', '.bin', 'tsx')
  }

  /**
   * The projects pool workers serve: every active (non-archived) registered
   * project, read fresh each pass so a project added, archived or unarchived
   * while the orchestrator runs is picked up without a restart.
   */
  servedProjects(): string[] {
    return this.store.projects.list().map((p) => p.id)
  }

  /**
   * One cheap, idempotent spawn pass. Called on the orchestrator's interval
   * (exception-wrapped there) and directly by tests/demo.
   */
  tick(): void {
    if (!this.config.pool.enabled || this.stopped) return
    const served = this.servedProjects()
    const demand = this.store.demandSummary()
    // work queued in an archived project is never served; it is reported instead
    const archived = new Set(this.store.projects.list({ includeArchived: true }).filter((p) => p.status === 'archived').map((p) => p.id))
    const items = demand.items.filter((i) => !archived.has(i.project))
    const parked = demand.items.filter((i) => archived.has(i.project))
    const online: Claimant[] = this.store
      .listWorkers()
      .filter((w) => w.status === 'online')
      .map((w) => {
        const c = workerClaimant(w, this.config.allowSelfVerify)
        // a worker that follows the registry serves whatever is active now,
        // even if its row still lists the set from its previous poll
        return w.meta['followsActiveProjects'] === true ? { ...c, projects: served } : c
      })
    const probeDue = this.blockedKind === 'crash' && this.breaker.probeDue(Date.now())
    const plan = decidePoolAction(
      {
        items,
        online,
        busyAgents: demand.busyAgents,
        managedAlive: this.managed.size,
        maxWorkers: this.config.pool.maxWorkers,
        spawn: this.spawnProfile(served),
      },
      this.blockedReason,
      probeDue
    )
    this.noteUnservable(plan.unservable, parked)
    const decision = plan.action
    if (decision !== 'spawn' && decision !== 'probe') return
    if (!this.runnerPreflight()) return
    if (decision === 'probe') this.breaker.beginProbe()
    this.spawnWorker(decision === 'probe')
  }

  /** Roles a spawned worker requests (pool.roles, 'all' = every catalog role). */
  private requestedRoles(): string[] {
    return this.config.pool.roles === 'all'
      ? this.catalog.listRoles().map((r) => r.config.name)
      : [...this.config.pool.roles]
  }

  /**
   * The worker a spawn would start, as the claim guards see it: the requested
   * roles the catalog actually has (a worker releases a claim for a role its
   * catalog lacks), at the catalog's versions, serving this project. The id is
   * fresh, so it never delivered anything.
   */
  private spawnProfile(served: string[] = this.servedProjects()): Claimant {
    const roleVersions: Record<string, string> = {}
    for (const name of this.requestedRoles()) {
      const role = this.catalog.getRole(name)
      if (role) roleVersions[name] = role.version
    }
    return {
      agentId: 'agent:pool-next',
      roles: Object.keys(roleVersions),
      roleVersions,
      projects: served,
      allowSelfVerify: this.config.allowSelfVerify,
    }
  }

  /** Say, on the status and once per task on the record, what would let a pool worker take each job. */
  private noteUnservable(entries: PoolPlan['unservable'], archived: readonly ClaimCandidate[] = []): void {
    const all = [
      ...entries.map(({ item, why }) => ({ item, missing: this.explain(item, why) })),
      ...archived.map((item) => ({
        item,
        missing: `No worker takes the ${item.step} step: project ${item.project} is archived, so the pool does not serve it. Unarchive the project (maop projects unarchive ${item.project}) or cancel the task.`,
      })),
    ]
    this.unservable = all.map(({ item, missing }) => {
      const key = `${item.taskId}:${missing}`
      if (!this.notedUnservable.has(key)) {
        this.notedUnservable.add(key)
        try {
          this.store.appendNote(item.taskId, ACTOR, missing)
        } catch (err) {
          if (!this.stopped) console.error('[maop] pool note failed:', err instanceof Error ? err.message : err)
        }
      }
      return {
        taskId: item.taskId,
        title: this.store.getTask(item.taskId)?.title ?? item.taskId,
        step: item.step,
        role: item.role,
        missing,
      }
    })
  }

  private explain(item: ClaimCandidate, why: Extract<Eligibility, { ok: false }>): string {
    const lead = `No worker can take the ${item.step} step (role ${item.role}): `
    const startOne = `or start a worker by hand that runs it`
    switch (why.reason) {
      case 'role': {
        if (!this.catalog.getRole(item.role) && item.role !== PLANNER_ROLE) {
          return lead + `role ${item.role} is not in the catalog at ${this.config.catalogDir}. Add the role there, ${startOne}.`
        }
        if (!this.catalog.getRole(item.role)) {
          return lead + `the catalog at ${this.config.catalogDir} has no ${item.role} role, so pool workers cannot plan. Add it.`
        }
        const roles = this.config.pool.roles === 'all' ? 'all' : this.config.pool.roles.join(', ')
        return lead + `pool workers run pool.roles (${roles}) in maop.config.json, which leaves out ${item.role}. Add it to pool.roles, ${startOne}.`
      }
      case 'pin': {
        const current = this.catalog.getRole(item.role)?.version.slice(0, 12) ?? 'none'
        return (
          lead +
          `role ${item.role} is pinned at version ${item.pinnedVersion?.slice(0, 12)} but the catalog has ${current}. ` +
          `Approve the current version in Decisions (Needs you) or with 'maop roles pin ${item.role}', or restore the pinned one.`
        )
      }
      case 'version_unreported':
        // a spawned worker reports the catalog's versions, so this means the catalog lacks the role
        return lead + `the catalog at ${this.config.catalogDir} has no version of role ${item.role} to report.`
      case 'project':
        return lead + `pool workers serve the active projects (${this.servedProjects().join(', ') || 'none'}), not ${item.project}. Register or unarchive it (maop projects), ${startOne}.`
      case 'self_verify':
        return lead + why.detail
    }
  }

  /**
   * Before the first spawn: check the configured runner's availability the way
   * the harness does (packages/harness/src/runners/*.available, replicated
   * minimally — claude: ANTHROPIC_API_KEY or `claude` on PATH; herder:
   * `herder` on PATH; mock: always). Unavailable → one pool.blocked, no spawn.
   */
  private runnerPreflight(): boolean {
    if (this.preflightDone) return this.preflightOk
    this.preflightDone = true
    const runner = this.config.pool.runner
    let ok = true
    let hint = ''
    if (runner === 'claude') {
      ok = Boolean(process.env.ANTHROPIC_API_KEY) || hasOnPath('claude')
      hint = 'needs ANTHROPIC_API_KEY or a `claude` binary on PATH'
    } else if (runner === 'herder') {
      ok = hasOnPath('herder')
      hint = 'needs `herder` on PATH'
    }
    if (!ok) this.block('static', `runner unavailable: "${runner}" ${hint}; no workers will be spawned`)
    this.preflightOk = ok
    return ok
  }

  private spawnWorker(isProbe: boolean): void {
    this.counter += 1
    // The random suffix makes the id unique per spawn, across orchestrator
    // restarts and instances: a SIGKILLed orchestrator's orphan keeps running
    // until idle-exit, and a reused id would merge two live processes into one
    // workers row (the orphan's exit marking the live worker offline, and
    // identity corruption breaking self-verify attribution). Everything that
    // matches managed workers does so by the 'agent:pool-' prefix, which the
    // suffix preserves.
    const workerId = `pool-${this.counter}-${randomBytes(2).toString('hex')}`
    const roles = this.requestedRoles()
    const args = [
      join(this.repoRoot, 'packages', 'harness', 'src', 'main.ts'),
      '--id', workerId,
      '--roles', roles.join(','),
      // every active project, re-read by the worker on each poll, so a project
      // created or unarchived later is served without waiting for a respawn
      // and an archived one is dropped
      '--projects', '@active',
      '--runner', this.config.pool.runner,
      '--poll', String(this.config.pool.pollMs),
      '--idle-exit', String(this.config.pool.idleStopMs),
    ]
    // cwd = the project root (where maop.config.json lives), so the worker
    // loads the same config/db/catalog this orchestrator serves.
    const child = this.spawnFn(this.tsxBin(), args, {
      cwd: this.config.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const spawnedAtMs = Date.now()
    const entry: ManagedChild = {
      child,
      pid: child.pid ?? -1,
      startedAt: nowIso(),
      spawnedAtMs,
      stderrTail: '',
      spawnError: null,
      isProbe,
      surviveTimer: null,
    }
    // An undefined pid means the spawn already failed ('error' + 'close' are
    // on their way, 'exit' never fires): never arm the survive timer for it —
    // a leaked timer would later RESET the crash breaker for a worker that
    // never ran.
    if (child.pid !== undefined) {
      // Any child surviving past the crash window proves spawning works again.
      entry.surviveTimer = setTimeout(() => this.noteSurvival(), CRASH_WINDOW_MS)
      entry.surviveTimer.unref()
    }
    this.managed.set(workerId, entry)

    const prefix = `[${workerId}] `
    child.stdout?.on('data', (buf: Buffer) => writePrefixed(process.stdout, prefix, buf))
    child.stderr?.on('data', (buf: Buffer) => {
      entry.stderrTail = (entry.stderrTail + buf.toString()).slice(-STDERR_TAIL_CHARS)
      writePrefixed(process.stderr, prefix, buf)
    })
    child.on('error', (err) => {
      // spawn failure (ENOENT/EACCES/EMFILE) or a late kill error; cleanup
      // happens in 'close', which fires exactly once in every case.
      entry.spawnError = String(err.message)
      entry.stderrTail = (entry.stderrTail + String(err.message)).slice(-STDERR_TAIL_CHARS)
    })
    // 'close', not 'exit': a failed spawn emits 'error' + 'close' but never
    // 'exit', which would leak the Map entry as phantom capacity forever.
    // 'close' also fires exactly once for normal exits, after stdio drains.
    child.on('close', (code, signal) => this.onChildClose(workerId, entry, code, signal))

    this.event(EVENT.POOL_WORKER_STARTED, {
      workerId,
      pid: entry.pid,
      roles,
      runner: this.config.pool.runner,
      ...(isProbe ? { probe: true } : {}),
    })
  }

  private onChildClose(
    workerId: string,
    entry: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (entry.surviveTimer) clearTimeout(entry.surviveTimer)
    if (!this.managed.delete(workerId)) return
    // pid -1 → the spawn itself failed (ENOENT/EACCES/EMFILE): no process ever
    // ran. It still COUNTS toward the crash breaker — a pool that cannot exec
    // workers must block loudly, not retry forever.
    const spawnFailed = entry.pid === -1
    this.event(
      EVENT.POOL_WORKER_STOPPED,
      spawnFailed
        ? { workerId, pid: null, code: null, signal, error: entry.spawnError ?? 'spawn failed' }
        : { workerId, pid: entry.pid, code, signal }
    )
    if (this.stopped) return
    const aliveMs = Date.now() - entry.spawnedAtMs
    if (!spawnFailed && aliveMs > CRASH_WINDOW_MS) {
      this.noteSurvival() // survived: reset the backoff, clear a crash block
      return
    }
    if (!spawnFailed && code === 0) {
      if (entry.isProbe) this.breaker.recordProbeEarlyCleanExit(Date.now())
      return
    }
    const tripped = this.breaker.recordCrash(Date.now(), entry.isProbe)
    if (tripped && this.blockedKind !== 'static') {
      const tail = entry.stderrTail.trim()
      const inS = Math.round(this.breaker.cooldownMs / 1000)
      this.block(
        'crash',
        (entry.isProbe
          ? `probe worker crashed within ${CRASH_WINDOW_MS / 1000}s of spawn; spawning stays paused — ` +
            `next probe worker in ${inS}s (cooldown doubles per crashed probe, max ${PROBE_COOLDOWN_MAX_MS / 60_000} min).`
          : `${CRASH_LIMIT} consecutive workers crashed within ${CRASH_WINDOW_MS / 1000}s of spawn; ` +
            `spawning paused — one probe worker retries in ${inS}s, and any worker surviving ` +
            `${CRASH_WINDOW_MS / 1000}s clears the block (an orchestrator restart also clears it).`) +
          (tail ? ` Last stderr: ${tail}` : '')
      )
    }
  }

  /** A worker outlived the crash window: reset the breaker and clear a crash-kind block. */
  private noteSurvival(): void {
    this.breaker.recordSurvival()
    if (this.blockedKind === 'crash') {
      this.blockedReason = null
      this.blockedKind = null
    }
  }

  private block(kind: 'static' | 'crash', reason: string): void {
    this.blockedReason = reason
    this.blockedKind = kind
    this.event(EVENT.POOL_BLOCKED, { reason })
  }

  /** Global audit row: task_id null, like worker.online/offline. */
  private event(type: string, data: Record<string, unknown>): void {
    // Child-lifecycle callbacks ('close', the survive timer) can land after
    // store.close() — e.g. a child exiting during shutdown. An audit write
    // must never become an uncaught throw in the event loop, so a
    // closed/closing store is swallowed here. While the store is open every
    // write still lands — including the pool.worker.stopped rows during
    // stop(), which are wanted audit.
    try {
      this.store.db
        .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
        .run(newId('ev'), null, type, ACTOR, JSON.stringify(data), nowIso())
    } catch (err) {
      if (!this.stopped) {
        console.error('[maop] pool audit write failed:', err instanceof Error ? err.message : err)
      }
    }
  }

  /**
   * Orchestrator shutdown only: SIGTERM every managed child (each finishes its
   * current attempt, then exits 0), wait up to graceMs for the managed set to
   * drain, then SIGKILL stragglers — safe, because the lease reaper requeues
   * whatever a killed worker left claimed, resuming from its checkpoint
   * (execution.md §1.3). Resolves when the managed set is empty.
   */
  async stop(opts?: { graceMs?: number }): Promise<void> {
    const graceMs = opts?.graceMs ?? 10_000
    this.stopped = true
    for (const entry of this.managed.values()) {
      if (entry.surviveTimer) clearTimeout(entry.surviveTimer)
      try {
        entry.child.kill('SIGTERM')
      } catch {
        // already gone
      }
    }
    const deadline = Date.now() + graceMs
    while (this.managed.size > 0 && Date.now() < deadline) await sleepMs(25)
    for (const entry of this.managed.values()) {
      try {
        entry.child.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
    // SIGKILL cannot be caught, so every straggler's 'close' is on its way.
    while (this.managed.size > 0) await sleepMs(25)
  }

  status(): PoolStatus {
    const nextProbeMs = this.blockedKind === 'crash' ? this.breaker.nextProbeAtMs() : null
    return {
      enabled: this.config.pool.enabled,
      maxWorkers: this.config.pool.maxWorkers,
      runner: this.config.pool.runner,
      managed: [...this.managed.entries()].map(([workerId, m]) => ({
        workerId,
        pid: m.pid,
        startedAt: m.startedAt,
      })),
      blocked: this.blockedReason,
      blockedKind: this.blockedKind,
      nextProbeAt: nextProbeMs === null ? null : new Date(nextProbeMs).toISOString(),
      unservable: this.unservable,
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** True when an executable with this name exists on PATH (mirrors harness runners/util.ts). */
function hasOnPath(binary: string): boolean {
  const pathVar = process.env.PATH ?? ''
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    try {
      const candidate = join(dir, binary)
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return true
    } catch {
      // not here; keep looking
    }
  }
  return false
}

function writePrefixed(out: NodeJS.WriteStream, prefix: string, buf: Buffer): void {
  const text = buf.toString()
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) out.write(prefix + line + '\n')
}
