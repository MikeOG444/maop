import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunContext, RunResult } from '../src/runners/types.ts'
import { BACKSTOP_GRACE_MS, runWithBackstop } from '../src/worker.ts'

/**
 * runWithBackstop only reads timeoutMs from the context, so a minimal object
 * is enough to exercise the helper directly (harness.md §7.2).
 */
const ctx = (timeoutMs: number): RunContext => ({ timeoutMs }) as RunContext

/** A runner whose promise never settles — the case the backstop exists for. */
const never = (): Promise<RunResult> => new Promise<RunResult>(() => {})

describe('runWithBackstop', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fails a never-settling run at timeoutMs + overheadMs + graceMs and aborts', async () => {
    const abort = new AbortController()
    let settled: RunResult | undefined
    const p = runWithBackstop(never, ctx(1000), abort, 500, 200)
    void p.then((r) => {
      settled = r
    })

    await vi.advanceTimersByTimeAsync(1699)
    expect(settled).toBeUndefined()
    expect(abort.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toEqual({
      outcome: { status: 'failed', notes: 'worker backstop timeout after 1700ms' },
    })
    expect(abort.signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('defaults overheadMs to 0: a runner that declares no overhead gets the bare grace', async () => {
    const abort = new AbortController()
    let settled: RunResult | undefined
    void runWithBackstop(never, ctx(1000), abort, undefined, 200).then((r) => {
      settled = r
    })

    await vi.advanceTimersByTimeAsync(1199)
    expect(settled).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toEqual({
      outcome: { status: 'failed', notes: 'worker backstop timeout after 1200ms' },
    })
  })

  it('propagates a synchronous throw without arming (or leaking) a timer', async () => {
    const abort = new AbortController()
    const boom = new Error('sync boom')
    await expect(
      runWithBackstop(
        () => {
          throw boom
        },
        ctx(1000),
        abort,
        0,
        200
      )
    ).rejects.toBe(boom)

    // nothing was armed, so nothing can fire a spurious later abort
    expect(vi.getTimerCount()).toBe(0)
    await vi.runAllTimersAsync()
    expect(abort.signal.aborted).toBe(false)
  })

  it('clears the timer when the run settles before the deadline', async () => {
    const abort = new AbortController()
    const result: RunResult = { outcome: { status: 'failed', notes: 'runner-native timeout' } }
    const got = await runWithBackstop(async () => result, ctx(1000), abort, 0, 200)
    expect(got).toBe(result)
    expect(vi.getTimerCount()).toBe(0)
    expect(abort.signal.aborted).toBe(false)
  })

  it('passes a release result through untouched when it wins the race', async () => {
    const abort = new AbortController()
    const release: RunResult = { release: true, reason: 'herder timeout', sessionId: 's1' }
    const got = await runWithBackstop(async () => release, ctx(1000), abort, 120_000, 200)
    expect(got).toBe(release)
    expect(vi.getTimerCount()).toBe(0)
    expect(abort.signal.aborted).toBe(false)
  })

  it('clamps a delay past the 32-bit setTimeout max instead of firing at 1ms', async () => {
    const abort = new AbortController()
    let settled: RunResult | undefined
    // ~35791 role timeoutMinutes overflows 2^31-1 ms; unclamped, Node would
    // treat the delay as 1ms and the backstop would fail every run instantly
    const huge = 2 ** 40
    void runWithBackstop(never, ctx(huge), abort, 0, BACKSTOP_GRACE_MS).then((r) => {
      settled = r
    })

    await vi.advanceTimersByTimeAsync(5)
    expect(settled).toBeUndefined()
    expect(abort.signal.aborted).toBe(false)

    // the timer is armed at exactly the clamp
    await vi.advanceTimersByTimeAsync(2 ** 31 - 1 - 5)
    expect(settled).toEqual({
      outcome: { status: 'failed', notes: `worker backstop timeout after ${2 ** 31 - 1}ms` },
    })
    expect(abort.signal.aborted).toBe(true)
  })
})
