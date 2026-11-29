// Worker-pool tests (v0.3). The spawn POLICY is a pure function
// (decidePoolAction) and the crash backoff is a clock-injected state machine
// (CrashBreaker), so both are testable without processes; the process-level
// paths (spawn failure, async stop/drain, closed-store audit writes) run
// against an injected spawnFn with fake children — these tests never spawn a
// real worker. Covered: the verify-independence spawn (the one case where
// demand <= capacity still spawns, because claimNext refuses
// self-verification), the managed-worker cap, demand<=capacity waiting, the
// blocked passthrough, the probe decision, and the pending-spawn double-spawn
// guard. Plus the GET /api/pool shapes (with a pool, and the inert same-shape
// response without one) and the pool's static blocked path (missing tsx
// binary).
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChildProcess, spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENT, MaopConfigSchema, Store, type DemandSummary, type MaopConfig } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { createApp } from './api.ts'
import {
  CRASH_LIMIT,
  CRASH_WINDOW_MS,
  CrashBreaker,
  decidePoolAction,
  PROBE_COOLDOWN_MAX_MS,
  PROBE_COOLDOWN_MS,
  WorkerPool,
} from './pool.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function demand(partial: Partial<DemandSummary> = {}): DemandSummary {
  return { executeClaimable: 0, verifyClaimable: 0, rolesNeeded: [], verifyDeliverers: {}, ...partial }
}

describe('decidePoolAction (pure spawn policy)', () => {
  it('spawns with zero workers online when any work is claimable (release a PRD with zero workers)', () => {
    expect(decidePoolAction(demand({ executeClaimable: 1, rolesNeeded: ['planner'] }), [], 0, 2, null)).toBe('spawn')
  })

  it('spawns when claimable demand exceeds online capacity', () => {
    const d = demand({ executeClaimable: 2, rolesNeeded: ['implementer'] })
    expect(decidePoolAction(d, [{ id: 'agent:hand-1' }], 0, 2, null)).toBe('spawn')
  })

  it('waits when demand fits the online capacity', () => {
    const d = demand({ executeClaimable: 1, rolesNeeded: ['implementer'] })
    expect(decidePoolAction(d, [{ id: 'agent:hand-1' }], 0, 2, null)).toBe('wait')
  })

  it('waits when there is no demand at all', () => {
    expect(decidePoolAction(demand(), [], 0, 2, null)).toBe('wait')
  })

  it('spawns for verify independence: the only online worker delivered the only verify-claimable task', () => {
    const d = demand({ verifyClaimable: 1, rolesNeeded: ['verifier'], verifyDeliverers: { t_1: 'agent:pool-1' } })
    // demand (1) does NOT exceed capacity (1), but the online worker cannot
    // verify its own delivery — only a new worker unblocks the task.
    expect(decidePoolAction(d, [{ id: 'agent:pool-1' }], 1, 2, null)).toBe('spawn')
  })

  it('waits when an independent verifier is already online', () => {
    const d = demand({ verifyClaimable: 1, rolesNeeded: ['verifier'], verifyDeliverers: { t_1: 'agent:pool-1' } })
    expect(decidePoolAction(d, [{ id: 'agent:pool-1' }, { id: 'agent:hand-2' }], 1, 3, null)).toBe('wait')
  })

  it('never spawns past maxWorkers, whatever the demand', () => {
    const d = demand({ executeClaimable: 10, verifyClaimable: 3, rolesNeeded: ['implementer'] })
    expect(decidePoolAction(d, [{ id: 'agent:pool-1' }, { id: 'agent:pool-2' }], 2, 2, null)).toBe('wait')
  })

  it('passes a blocked reason through instead of spawning', () => {
    const d = demand({ executeClaimable: 5 })
    expect(decidePoolAction(d, [], 0, 2, 'runner unavailable: "claude" needs ANTHROPIC_API_KEY'))
      .toBe('blocked-runner unavailable: "claude" needs ANTHROPIC_API_KEY')
  })

  it('returns probe when blocked, the cooldown has elapsed, and an unblocked pool would spawn', () => {
    const d = demand({ executeClaimable: 1, rolesNeeded: ['planner'] })
    expect(decidePoolAction(d, [], 0, 2, 'crash backoff', true)).toBe('probe')
  })

  it('stays blocked when the probe is due but there is no demand', () => {
    expect(decidePoolAction(demand(), [], 0, 2, 'crash backoff', true)).toBe('blocked-crash backoff')
  })

  it('stays blocked when the probe is due but the pool is at its cap', () => {
    const d = demand({ executeClaimable: 5 })
    expect(decidePoolAction(d, [], 2, 2, 'crash backoff', true)).toBe('blocked-crash backoff')
  })

  it('stays blocked when the probe is not yet due, whatever the demand', () => {
    const d = demand({ executeClaimable: 5 })
    expect(decidePoolAction(d, [], 0, 2, 'crash backoff', false)).toBe('blocked-crash backoff')
  })
})

describe('CrashBreaker (clock-injected crash backoff state machine)', () => {
  it('blocks only at CRASH_LIMIT consecutive crashes', () => {
    const b = new CrashBreaker()
    for (let i = 1; i < CRASH_LIMIT; i++) {
      expect(b.recordCrash(0, false)).toBe(false)
      expect(b.isBlocked).toBe(false)
    }
    expect(b.recordCrash(0, false)).toBe(true)
    expect(b.isBlocked).toBe(true)
    expect(b.nextProbeAtMs()).toBe(PROBE_COOLDOWN_MS)
  })

  it('allows one probe only after the cooldown, and none while one is in flight', () => {
    const b = new CrashBreaker()
    for (let i = 0; i < CRASH_LIMIT; i++) b.recordCrash(1000, false)
    expect(b.probeDue(1000)).toBe(false)
    expect(b.probeDue(1000 + PROBE_COOLDOWN_MS - 1)).toBe(false)
    expect(b.probeDue(1000 + PROBE_COOLDOWN_MS)).toBe(true)
    b.beginProbe()
    expect(b.probeDue(1000 + PROBE_COOLDOWN_MS)).toBe(false)
  })

  it('a crashed probe re-arms the block with the cooldown doubled, capped at 15 min', () => {
    const b = new CrashBreaker()
    for (let i = 0; i < CRASH_LIMIT; i++) b.recordCrash(0, false)
    let now = PROBE_COOLDOWN_MS
    let expected = PROBE_COOLDOWN_MS
    // crash probe after probe: 60s → 120s → 240s → 480s → 900s (cap) → 900s
    for (let i = 0; i < 6; i++) {
      expect(b.probeDue(now)).toBe(true)
      b.beginProbe()
      expect(b.recordCrash(now, true)).toBe(true)
      expected = Math.min(expected * 2, PROBE_COOLDOWN_MAX_MS)
      expect(b.nextProbeAtMs()).toBe(now + expected)
      expect(b.probeDue(now + expected - 1)).toBe(false)
      now += expected
    }
    expect(b.cooldownMs).toBe(PROBE_COOLDOWN_MAX_MS)
  })

  it('any survival fully resets the breaker: block cleared, cooldown back to 60s, count zeroed', () => {
    const b = new CrashBreaker()
    for (let i = 0; i < CRASH_LIMIT; i++) b.recordCrash(0, false)
    b.beginProbe()
    b.recordCrash(PROBE_COOLDOWN_MS, true) // cooldown now doubled
    b.recordSurvival()
    expect(b.isBlocked).toBe(false)
    expect(b.nextProbeAtMs()).toBeNull()
    expect(b.cooldownMs).toBe(PROBE_COOLDOWN_MS)
    // and the consecutive count starts over
    expect(b.recordCrash(0, false)).toBe(false)
  })

  it('a probe crash after the block was already cleared counts as an ordinary crash', () => {
    const b = new CrashBreaker()
    for (let i = 0; i < CRASH_LIMIT; i++) b.recordCrash(0, false)
    b.beginProbe()
    b.recordSurvival() // another child survived while the probe was in flight
    expect(b.recordCrash(PROBE_COOLDOWN_MS, true)).toBe(false) // 1 of CRASH_LIMIT, no instant re-arm
    expect(b.isBlocked).toBe(false)
  })

  it('a probe exiting 0 within the window restarts the cooldown without doubling', () => {
    const b = new CrashBreaker()
    for (let i = 0; i < CRASH_LIMIT; i++) b.recordCrash(0, false)
    b.beginProbe()
    b.recordProbeEarlyCleanExit(PROBE_COOLDOWN_MS + 5)
    expect(b.isBlocked).toBe(true)
    expect(b.cooldownMs).toBe(PROBE_COOLDOWN_MS)
    expect(b.nextProbeAtMs()).toBe(PROBE_COOLDOWN_MS + 5 + PROBE_COOLDOWN_MS)
  })

  it('counts an alive managed child without a workers row yet as capacity (no double-spawn)', () => {
    // One child was just spawned (managedAlive 1) but has not heartbeated, so
    // the workers table shows nobody online. Demand of 1 is already covered.
    const d = demand({ executeClaimable: 1, rolesNeeded: ['planner'] })
    expect(decidePoolAction(d, [], 1, 2, null)).toBe('wait')
  })

  it('suppresses the verify-independence spawn while a fresh managed child is still registering', () => {
    // The pending child has delivered nothing: it IS the independent verifier
    // already on its way, so spawning again would overshoot.
    const d = demand({ verifyClaimable: 1, rolesNeeded: ['verifier'], verifyDeliverers: { t_1: 'agent:hand-1' } })
    expect(decidePoolAction(d, [{ id: 'agent:hand-1' }], 1, 3, null)).toBe('wait')
  })
})

describe('WorkerPool status + GET /api/pool', () => {
  let store: Store
  let catalog: Catalog
  let catalogDir: string

  beforeEach(() => {
    store = new Store(':memory:')
    catalogDir = mkdtempSync(join(tmpdir(), 'maop-pool-test-'))
    scaffoldDefaultCatalog(catalogDir)
    catalog = loadCatalog(catalogDir)
  })

  afterEach(() => {
    store.close()
    rmSync(catalogDir, { recursive: true, force: true })
  })

  function poolConfig(): MaopConfig {
    return { ...MaopConfigSchema.parse({ pool: { enabled: true, runner: 'mock' } }), root: catalogDir }
  }

  it('GET /api/pool returns PoolStatus when a pool is attached', async () => {
    const config = poolConfig()
    const pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT })
    const app = createApp({ config, store, catalog, pool })
    const res = await app.request('/api/pool')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      enabled: true,
      maxWorkers: 2,
      runner: 'mock',
      managed: [],
      blocked: null,
      blockedKind: null,
      nextProbeAt: null,
    })
    await pool.stop()
  })

  it('GET /api/pool keeps the same shape, with inert values, when no pool exists', async () => {
    const config = { ...MaopConfigSchema.parse({}), root: catalogDir }
    const app = createApp({ config, store, catalog })
    const res = await app.request('/api/pool')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      enabled: false,
      maxWorkers: 0,
      runner: null,
      managed: [],
      blocked: null,
      blockedKind: null,
      nextProbeAt: null,
    })
  })

  it('blocks at construction, with one pool.blocked audit row, when the tsx binary is missing', async () => {
    const config = poolConfig()
    const pool = new WorkerPool({ config, store, catalog, repoRoot: join(catalogDir, 'nowhere') })
    expect(pool.status().blocked).toContain('tsx')
    expect(pool.status().blockedKind).toBe('static')
    expect(pool.status().nextProbeAt).toBeNull() // static blocks never probe
    const events = store.listEvents({ limit: 100 }).filter((e) => e.type === EVENT.POOL_BLOCKED)
    expect(events).toHaveLength(1)
    expect(events[0]!.taskId).toBeNull()
    // blocked pool never spawns, even with claimable demand on the record
    store.createTask({ title: 'T', outcome: 'O', owner: 'human:mike' }, 'human:mike')
    pool.tick()
    expect(pool.status().managed).toEqual([])
    await pool.stop()
  })

  it('a ticking pool with no claimable demand spawns nothing', async () => {
    const config = poolConfig()
    const pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT })
    pool.tick()
    pool.tick()
    expect(pool.status().managed).toEqual([])
    expect(store.listEvents({ limit: 100 }).filter((e) => e.type === EVENT.POOL_WORKER_STARTED)).toHaveLength(0)
    await pool.stop()
  })
})

// ---------------------------------------------------------------------------
// Process-level paths against an injected spawnFn — no real processes.
// ---------------------------------------------------------------------------

/** Stand-in for a spawned child: an EventEmitter with the bits the pool touches. */
class FakeChild extends EventEmitter {
  pid: number | undefined
  stdout = null
  stderr = null
  signals: string[] = []
  constructor(
    pid: number | undefined,
    private readonly onKill?: (signal: string, self: FakeChild) => void
  ) {
    super()
    this.pid = pid
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    this.onKill?.(signal, this)
    return true
  }
  /** What Node does when spawn itself fails: 'error' then 'close' — never 'exit'. */
  failSpawn(message: string): void {
    this.emit('error', new Error(message))
    this.emit('close', null, null)
  }
  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('close', code, signal)
  }
}

describe('WorkerPool process paths (injected spawnFn)', () => {
  let store: Store
  let catalog: Catalog
  let catalogDir: string
  let children: FakeChild[]

  beforeEach(() => {
    store = new Store(':memory:')
    catalogDir = mkdtempSync(join(tmpdir(), 'maop-pool-test-'))
    scaffoldDefaultCatalog(catalogDir)
    catalog = loadCatalog(catalogDir)
    children = []
  })

  afterEach(() => {
    vi.useRealTimers()
    store.close()
    rmSync(catalogDir, { recursive: true, force: true })
  })

  function poolConfig(): MaopConfig {
    return { ...MaopConfigSchema.parse({ pool: { enabled: true, runner: 'mock' } }), root: catalogDir }
  }

  function makePool(nextChild: () => FakeChild): WorkerPool {
    const spawnFn = ((): ChildProcess => {
      const child = nextChild()
      children.push(child)
      return child as unknown as ChildProcess
    }) as unknown as typeof spawn
    return new WorkerPool({ config: poolConfig(), store, catalog, repoRoot: REPO_ROOT, spawnFn })
  }

  /** One planning task = claimable demand of 1 under the planner role. */
  function addPlanningDemand(): void {
    const t = store.createTask({ title: 'P', outcome: 'O', owner: 'human:mike' }, 'human:mike')
    store.transition(t.id, ['tasked'], 'planning', 'test')
  }

  function stoppedEvents() {
    return store
      .listEvents({ limit: 100 })
      .filter((e) => e.type === EVENT.POOL_WORKER_STOPPED)
      .map((e) => e.data as Record<string, unknown>)
  }

  it('a failed spawn leaves no phantom capacity, is audited with code null + the error, and trips the breaker', () => {
    vi.useFakeTimers()
    const pool = makePool(() => new FakeChild(undefined)) // pid undefined = spawn failure
    addPlanningDemand()

    for (let i = 1; i <= CRASH_LIMIT; i++) {
      pool.tick()
      expect(children).toHaveLength(i)
      children[i - 1]!.failSpawn('spawn tsx ENOENT')
      // the Map entry is removed on 'close': no phantom capacity survives
      expect(pool.status().managed).toEqual([])
    }

    const stopped = stoppedEvents()
    expect(stopped).toHaveLength(CRASH_LIMIT)
    for (const data of stopped) {
      expect(data['code']).toBeNull()
      expect(data['pid']).toBeNull()
      expect(String(data['error'])).toContain('ENOENT')
    }

    // spawn failures COUNT toward the crash breaker: blocked after CRASH_LIMIT
    expect(pool.status().blockedKind).toBe('crash')
    expect(pool.status().blocked).toContain('probe')
    expect(pool.status().nextProbeAt).not.toBeNull()

    // and the leaked survive timer does NOT reset the breaker 10s later
    vi.advanceTimersByTime(CRASH_WINDOW_MS + 1000)
    expect(pool.status().blockedKind).toBe('crash')

    // while blocked and before the cooldown, nothing spawns
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT)
  })

  it('a crash block recovers for real: probe after the cooldown, doubled cooldown on probe crash, cleared on survival', () => {
    vi.useFakeTimers()
    const pool = makePool(() => new FakeChild(1000 + children.length))
    addPlanningDemand()

    // three immediate crashes → blocked
    for (let i = 1; i <= CRASH_LIMIT; i++) {
      pool.tick()
      children[i - 1]!.close(1)
    }
    expect(pool.status().blockedKind).toBe('crash')
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT) // not yet due

    // first probe after 60s; it crashes → re-armed with the cooldown doubled
    vi.advanceTimersByTime(PROBE_COOLDOWN_MS)
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT + 1)
    children[CRASH_LIMIT]!.close(1)
    expect(pool.status().blockedKind).toBe('crash')
    expect(pool.status().blocked).toContain('probe worker crashed')

    vi.advanceTimersByTime(PROBE_COOLDOWN_MS)
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT + 1) // doubled cooldown: 60s is not enough now

    // second probe at 120s; it SURVIVES the crash window → block cleared, breaker reset
    vi.advanceTimersByTime(PROBE_COOLDOWN_MS)
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT + 2)
    vi.advanceTimersByTime(CRASH_WINDOW_MS + 1)
    expect(pool.status().blocked).toBeNull()
    expect(pool.status().blockedKind).toBeNull()
    expect(pool.status().nextProbeAt).toBeNull()

    // the surviving probe is still the one managed worker; demand is covered, no extra spawn
    pool.tick()
    expect(children).toHaveLength(CRASH_LIMIT + 2)

    // drain so stop() has nothing to wait on under fake timers
    children[CRASH_LIMIT + 1]!.close(0)
    expect(pool.status().managed).toEqual([])
  })

  it('a child surviving the window clears a crash block from the exit path too', () => {
    vi.useFakeTimers()
    const pool = makePool(() => new FakeChild(2000 + children.length))
    addPlanningDemand()
    pool.tick()
    const survivor = children[0]!
    // the survivor's own 10s timer fires while nothing is blocked yet
    vi.advanceTimersByTime(CRASH_WINDOW_MS + 1)
    // now three fast crashes from later spawns trip the breaker
    addPlanningDemand()
    addPlanningDemand()
    pool.tick() // second child (cap is 2)
    for (let i = 0; i < CRASH_LIMIT; i++) {
      children[children.length - 1]!.close(1)
      pool.tick()
    }
    expect(pool.status().blockedKind).toBe('crash')
    // the long-lived first child exits cleanly, well past ITS crash window:
    // the survived branch of the close handler clears the crash block
    survivor.close(0)
    expect(pool.status().blocked).toBeNull()
    expect(pool.status().blockedKind).toBeNull()
    expect(pool.status().managed).toEqual([])
  })

  it('managed ids are unique per spawn and keep the pool- prefix', () => {
    const pool = makePool(() => new FakeChild(3000 + children.length))
    addPlanningDemand()
    addPlanningDemand()
    pool.tick()
    pool.tick()
    const ids = pool.status().managed.map((m) => m.workerId)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^pool-\d+-[0-9a-f]{4}$/)
    for (const child of children) child.close(0)
  })

  it('async stop() SIGTERMs children, waits, and resolves once the managed set drains', async () => {
    const pool = makePool(
      () =>
        new FakeChild(4000 + children.length, (signal, self) => {
          if (signal === 'SIGTERM') setTimeout(() => self.close(0, 'SIGTERM'), 20)
        })
    )
    addPlanningDemand()
    addPlanningDemand()
    pool.tick()
    pool.tick()
    expect(pool.status().managed).toHaveLength(2)
    await pool.stop({ graceMs: 2000 })
    expect(pool.status().managed).toEqual([])
    expect(children.every((c) => c.signals.includes('SIGTERM'))).toBe(true)
    expect(children.some((c) => c.signals.includes('SIGKILL'))).toBe(false)
    expect(stoppedEvents()).toHaveLength(2) // stopped rows written while the store is open
  })

  it('async stop() SIGKILLs stragglers after the grace and still resolves empty', async () => {
    const pool = makePool(
      () =>
        new FakeChild(5000 + children.length, (signal, self) => {
          if (signal === 'SIGKILL') setTimeout(() => self.close(null, 'SIGKILL'), 5) // ignores SIGTERM
        })
    )
    addPlanningDemand()
    pool.tick()
    await pool.stop({ graceMs: 60 })
    expect(pool.status().managed).toEqual([])
    expect(children[0]!.signals).toContain('SIGTERM')
    expect(children[0]!.signals).toContain('SIGKILL')
  })

  it('a child exit after store.close() never throws into the event loop', async () => {
    const pool = makePool(() => new FakeChild(6000))
    addPlanningDemand()
    pool.tick()
    const child = children[0]!
    const stopPromise = pool.stop({ graceMs: 2000 })
    store.close() // the shutdown race: store gone before the child's 'close'
    expect(() => child.close(0, 'SIGTERM')).not.toThrow()
    await stopPromise
    expect(pool.status().managed).toEqual([])
  })
})
