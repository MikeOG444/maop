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
  EVENT,
  newId,
  nowIso,
  type DemandSummary,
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
}

export type PoolDecision = 'spawn' | 'probe' | 'wait' | `blocked-${string}`

/**
 * Pure per-tick spawn decision (exported so the policy is testable without
 * processes). Spawn one worker this tick when under the managed-worker cap AND
 * either
 *   (a) claimable demand exceeds online capacity, or
 *   (b) there is verify-claimable work but every online worker is the
 *       deliverer of every verify-claimable task — claimNext refuses
 *       self-verification, so only a NEW worker can unblock it.
 *
 * Capacity counts hand-started and pool-managed workers alike. A managed
 * child that is alive but has not yet written its workers row (no first
 * heartbeat yet) still counts as capacity — otherwise every tick between
 * spawn and first heartbeat would double-spawn. For the same reason such a
 * pending child suppresses clause (b): it has delivered nothing, so it IS the
 * independent verifier already on its way.
 *
 * While blocked, the decision is 'blocked-<reason>' — except that a crash-kind
 * block whose probe cooldown has elapsed (`probeDue`) returns 'probe' when an
 * unblocked pool would spawn: one trial worker whose survival clears the block.
 */
export function decidePoolAction(
  demand: DemandSummary,
  onlineWorkers: readonly { id: string }[],
  managedAlive: number,
  maxWorkers: number,
  blocked: string | null,
  probeDue = false
): PoolDecision {
  if (blocked !== null) {
    if (probeDue && decidePoolAction(demand, onlineWorkers, managedAlive, maxWorkers, null) === 'spawn') {
      return 'probe'
    }
    return `blocked-${blocked}`
  }
  if (managedAlive >= maxWorkers) return 'wait'
  // Managed children register as 'agent:pool-<n>-<hex>'; the ones not yet
  // online are extra capacity on top of the workers table.
  const managedOnline = onlineWorkers.filter((w) => w.id.startsWith('agent:pool-')).length
  const pendingManaged = Math.max(0, managedAlive - managedOnline)
  const capacity = onlineWorkers.length + pendingManaged
  if (demand.executeClaimable + demand.verifyClaimable > capacity) return 'spawn'
  const verifyTaskIds = Object.keys(demand.verifyDeliverers)
  const verifyStalledOnSelf =
    demand.verifyClaimable > 0 &&
    pendingManaged === 0 &&
    onlineWorkers.every((w) => verifyTaskIds.every((t) => demand.verifyDeliverers[t] === w.id))
  return verifyStalledOnSelf ? 'spawn' : 'wait'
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

  constructor(opts: WorkerPoolOptions) {
    this.config = opts.config
    this.store = opts.store
    this.catalog = opts.catalog
    this.repoRoot = opts.repoRoot
    this.spawnFn = opts.spawnFn ?? spawn
    if (this.config.pool.enabled && !existsSync(this.tsxBin())) {
      this.block('static', `cannot start workers: ${this.tsxBin()} not found (run npm install in the MAOP repo)`)
    }
  }

  private tsxBin(): string {
    return join(this.repoRoot, 'node_modules', '.bin', 'tsx')
  }

  /**
   * One cheap, idempotent spawn pass. Called on the orchestrator's interval
   * (exception-wrapped there) and directly by tests/demo.
   */
  tick(): void {
    if (!this.config.pool.enabled || this.stopped) return
    const demand = this.store.demandSummary(this.config.project)
    const online = this.store.listWorkers().filter((w) => w.status === 'online')
    const probeDue = this.blockedKind === 'crash' && this.breaker.probeDue(Date.now())
    const decision = decidePoolAction(
      demand,
      online,
      this.managed.size,
      this.config.pool.maxWorkers,
      this.blockedReason,
      probeDue
    )
    if (decision !== 'spawn' && decision !== 'probe') return
    if (!this.runnerPreflight()) return
    if (decision === 'probe') this.breaker.beginProbe()
    this.spawnWorker(decision === 'probe')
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
    const roles =
      this.config.pool.roles === 'all'
        ? this.catalog.listRoles().map((r) => r.config.name)
        : this.config.pool.roles
    const args = [
      join(this.repoRoot, 'packages', 'harness', 'src', 'main.ts'),
      '--id', workerId,
      '--roles', roles.join(','),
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
