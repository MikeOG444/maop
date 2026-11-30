/**
 * GET /api/metrics/scoped?from&to&project&prd — the owner's drill-down
 * metrics (All projects → Project → PRD) for one half-open range [from, to).
 * Semantics live in @maop/core metrics.ts; `maop metrics --json` prints the
 * identical object for the same inputs.
 */
import type { Hono } from 'hono'
import { MetricsInputError, scopedMetrics, type Store } from '@maop/core'

export function mountMetricsRoutes(app: Hono, store: Store): void {
  app.get('/api/metrics/scoped', (c) => {
    // from/to accept any Date.parse-able form and are normalized to ISO-UTC
    // (the stored created_at representation) before comparison, like /api/metrics ?since.
    const q = (name: string) => c.req.query(name) || undefined
    try {
      return c.json(scopedMetrics(store, { from: q('from'), to: q('to'), project: q('project'), prdId: q('prd') }))
    } catch (err) {
      if (err instanceof MetricsInputError) return c.json({ error: err.message }, err.status)
      throw err
    }
  })
}
