import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Catalog } from '@maop/catalog'
import type { MaopConfig, Store } from '@maop/core'
import { Store as RealStore } from '@maop/core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from '../src/worker.ts'
import { READY_HANDOFF } from '../../core/test/helpers.ts'

/**
 * Run-loop lifecycle tests (idle-exit and the stopping flag), driven with fake
 * timers at the class level — no real process, no real store. The Worker only
 * touches upsertWorker/heartbeatWorker/claimNext/markWorkerOffline on an idle
 * loop, so a four-method stub is a faithful stand-in; where a test needs claims
 * to "succeed" it overrides tick() on the instance, which is exactly the
 * boundary the loop consumes (true = a claim was processed).
 */

function makeStore() {
  return {
    upsertWorker: vi.fn(),
    heartbeatWorker: vi.fn(),
    claimNext: vi.fn(() => null),
    markWorkerOffline: vi.fn(),
  }
}

const catalog = {
  getRole: (name: string) => ({ name, version: '1.0.0' }),
} as unknown as Catalog

const config = {
  project: 'default',
  pollMs: 500,
  leaseMs: 60_000,
  allowSelfVerify: false,
} as MaopConfig

function makeWorker(opts: { idleExitMs?: number } = {}) {
  const store = makeStore()
  const worker = new Worker({
    config,
    store: store as unknown as Store,
    catalog,
    roles: ['dev'],
    runner: 'mock',
    id: 'w-test',
    idleExitMs: opts.idleExitMs,
  })
  return { worker, store }
}

/** Shadow the prototype's tick with a stub on the instance. */
function stubTick(worker: Worker, impl: () => Promise<boolean>) {
  const spy = vi.fn(impl)
  ;(worker as unknown as { tick: () => Promise<boolean> }).tick = spy
  return spy
}

describe('Worker run-loop lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('exits the run loop (resolving run()) after idleExitMs with no claims, and marks itself offline', async () => {
    const { worker, store } = makeWorker({ idleExitMs: 2000 })
    let resolved = false
    void worker.run().then(() => {
      resolved = true
    })

    // polls at t=0,500,...; the idle check first exceeds 2000ms at t=2500
    await vi.advanceTimersByTimeAsync(2400)
    expect(resolved).toBe(false)
    expect(store.claimNext.mock.calls.length).toBeGreaterThan(1)

    await vi.advanceTimersByTimeAsync(200)
    expect(resolved).toBe(true)
    expect(store.markWorkerOffline).toHaveBeenCalledWith('agent:w-test', 'agent:w-test')
  })

  it('resets the idle clock on every successful claim', async () => {
    const { worker } = makeWorker({ idleExitMs: 1000 })
    // 15 successful ticks 100ms apart (t=0..1400) span PAST idleExitMs: with
    // no reset, the first idle check after they end (t=1500, 1500ms since
    // start) would exit immediately. With the reset it keeps polling until
    // >1000ms after the LAST claim (t=1400): checks at 2000 (600ms, stays)
    // and 2500 (1100ms, exits).
    let successes = 15
    stubTick(worker, async () => successes-- > 0)
    let resolved = false
    void worker.run().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(1600)
    expect(resolved).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    expect(resolved).toBe(true)
  })

  it('polls indefinitely without idleExitMs, until stop()', async () => {
    const { worker, store } = makeWorker({})
    let resolved = false
    void worker.run().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(600_000)
    expect(resolved).toBe(false)

    worker.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(true)
    expect(store.markWorkerOffline).toHaveBeenCalledTimes(1)
  })

  it('attempts no claim once stopping', async () => {
    const { worker, store } = makeWorker({})
    let resolved = false
    void worker.run().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(1000) // claims at t=0,500,1000
    const before = store.claimNext.mock.calls.length
    expect(before).toBeGreaterThan(0)

    worker.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(resolved).toBe(true)
    expect(store.claimNext.mock.calls.length).toBe(before)
  })

  it('lets an in-flight tick finish after stop(), then exits without another claim', async () => {
    const { worker, store } = makeWorker({})
    let finishTick!: (found: boolean) => void
    const tick = stubTick(worker, () => new Promise<boolean>((resolve) => (finishTick = resolve)))
    let resolved = false
    void worker.run().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(tick).toHaveBeenCalledTimes(1)

    // stopping mid-run must NOT abandon the run: run() keeps waiting for the
    // in-flight tick (whose fenced write happens inside it) ...
    worker.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(resolved).toBe(false)

    // ... and once it settles, the loop exits with no further claim attempt
    finishTick(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(true)
    expect(tick).toHaveBeenCalledTimes(1)
    expect(store.markWorkerOffline).toHaveBeenCalledTimes(1)
  })
})

describe('busy-worker liveness', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the workers row fresh during a long run, even under a long claim lease', async () => {
    vi.useFakeTimers()
    const workspacesDir = mkdtempSync(join(tmpdir(), 'maop-heartbeat-'))
    const store = new RealStore(':memory:')
    try {
      const task = store.createTask(
        { ...READY_HANDOFF, title: 'Long job', outcome: 'O', owner: 'human:mike', role: 'dev', scope: { notes: 'test scope', mock: { delayMs: 60_000 } } },
        'human:mike'
      )
      store.transition(task.id, ['tasked'], 'ready', 'test')
      const worker = new Worker({
        config: { ...config, leaseMs: 300_000, workspacesDir, catalogDir: workspacesDir } as MaopConfig,
        store,
        catalog: {
          getRole: (name: string) => ({
            version: '1',
            dir: workspacesDir,
            config: { name, timeoutMinutes: 5, skills: [], mcp: [], owns: [], handsOff: [], instructions: '' },
          }),
        } as unknown as Catalog,
        roles: ['dev'],
        runner: 'mock',
        id: 'w-long',
      })
      store.upsertWorker({ id: 'agent:w-long', name: 'w-long', roles: ['dev'], runner: 'mock' })
      const running = worker.tick()
      await vi.advanceTimersByTimeAsync(45_000)
      const beat = Date.parse(store.listWorkers()[0]!.heartbeatAt)
      // the orchestrator marks a worker offline after 30s of silence
      expect(Date.now() - beat).toBeLessThan(30_000)
      await vi.advanceTimersByTimeAsync(20_000)
      await running
    } finally {
      store.close()
      rmSync(workspacesDir, { recursive: true, force: true })
    }
  })
})
