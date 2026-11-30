/**
 * The retention loop: applies the owner's retention settings (global
 * default, per-project override wins) once at start and then hourly. With
 * nothing configured each pass is a no-op. A pass never overlaps another;
 * stop() waits for one in flight, so the store can be closed safely after.
 */
import { applyRetention, type CleanupContext, type RetentionRun } from '@maop/core'

export const RETENTION_INTERVAL_MS = 60 * 60_000

export class RetentionLoop {
  private timer: NodeJS.Timeout | undefined
  private running: Promise<RetentionRun[]> | null = null

  constructor(
    private readonly ctx: CleanupContext,
    private readonly intervalMs = RETENTION_INTERVAL_MS,
    private readonly log: (msg: string) => void = (m) => console.error(m)
  ) {}

  start(): void {
    void this.runOnce()
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs)
    this.timer.unref?.()
  }

  /** One pass; returns the in-flight pass instead of starting a second. */
  runOnce(): Promise<RetentionRun[]> {
    if (this.running) return this.running
    this.running = applyRetention(this.ctx, 'orchestrator')
      .then((runs) => {
        const hit = runs.filter((r) => r.tasks > 0 || r.workspaces > 0)
        if (hit.length) this.log(`[maop] retention: ${hit.map((r) => `${r.project} -${r.tasks} tasks -${r.workspaces} workspaces`).join(', ')}`)
        return runs
      })
      .catch((err) => {
        this.log(`[maop] retention failed: ${err instanceof Error ? err.message : String(err)}`)
        return []
      })
      .finally(() => {
        this.running = null
      })
    return this.running
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.running) await this.running
  }
}
