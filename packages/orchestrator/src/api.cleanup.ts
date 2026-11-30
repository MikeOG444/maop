/**
 * Cleanup, retention and storage over HTTP (the dashboard Storage view).
 *
 *   GET  /api/cleanup/preview?project&olderThan=30d|before=ISO&states=a,b&records=0&workers=1&workerAge=7d&workspaces=1&includePublished=1
 *   POST /api/cleanup/apply   { ...the same fields, vacuum?, by }  → recomputes, then deletes
 *   GET  /api/retention        → global default, per-project overrides, effective days, purge watermarks, last runs
 *   PUT  /api/retention        { days?: number|null, project?, includePublished?: boolean, by }
 *   GET  /api/storage          → database (file + WAL) and workspace sizes per project
 *
 * Preview and apply share @maop/core cleanup.ts, so the dashboard, the CLI
 * and the orchestrator's retention loop apply exactly the same rules.
 */
import type { Context, Hono } from 'hono'
import {
  cleanupApply,
  cleanupPreview,
  CleanupInputError,
  EVENT,
  parseAge,
  retentionView,
  setRetention,
  storageSizes,
  type CleanupContext,
  type CleanupInput,
  type MaopConfig,
  type Store,
  type TaskState,
} from '@maop/core'

export interface CleanupApiOptions {
  config: MaopConfig
  store: Store
}

type Source = (name: string) => unknown

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function flag(v: unknown, dflt: boolean): boolean {
  if (v === undefined || v === null || v === '') return dflt
  if (typeof v === 'boolean') return v
  return v === '1' || v === 'true' || v === 'yes'
}

/** Query string or JSON body → CleanupInput; throws CleanupInputError on bad values. */
export function cleanupInputFrom(get: Source): CleanupInput {
  const input: CleanupInput = {}
  const project = str(get('project'))
  if (project) input.project = project
  const before = str(get('before'))
  const olderThan = str(get('olderThan'))
  if (before) input.before = before
  else if (olderThan) input.olderThanMs = parseAge(olderThan)
  const states = get('states')
  const list = Array.isArray(states) ? states : typeof states === 'string' ? states.split(',') : []
  const cleaned = list.map((s) => String(s).trim()).filter(Boolean)
  if (cleaned.length) input.states = cleaned as TaskState[]
  input.records = flag(get('records'), true)
  input.workers = flag(get('workers'), false)
  const workerAge = str(get('workerAge'))
  if (workerAge) input.staleWorkerAgeMs = parseAge(workerAge)
  input.workspaces = flag(get('workspaces'), false)
  input.includePublished = flag(get('includePublished'), false)
  if (flag(get('vacuum'), false)) input.vacuum = true
  return input
}

export function mountCleanupApi(app: Hono, opts: CleanupApiOptions): void {
  const { store, config } = opts
  const ctx: CleanupContext = { store, workspacesDir: config.workspacesDir, dbPath: config.dbPath }
  const bad = (c: Context, err: unknown) => {
    if (err instanceof CleanupInputError) return c.json({ error: err.message }, 400)
    throw err
  }

  app.get('/api/cleanup/preview', async (c) => {
    try {
      return c.json(await cleanupPreview(ctx, cleanupInputFrom((k) => c.req.query(k))))
    } catch (err) {
      return bad(c, err)
    }
  })

  app.post('/api/cleanup/apply', async (c) => {
    let body: Record<string, unknown>
    try {
      const raw: unknown = await c.req.json()
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error()
      body = raw as Record<string, unknown>
    } catch {
      return c.json({ error: 'request body must be a JSON object' }, 400)
    }
    if (typeof body.by !== 'string' || body.by === '') return c.json({ error: 'body must include by: string' }, 400)
    try {
      const res = await cleanupApply(ctx, cleanupInputFrom((k) => body[k]), body.by)
      return c.json(res)
    } catch (err) {
      return bad(c, err)
    }
  })

  app.get('/api/retention', (c) => {
    const runs = (
      store.db
        .prepare(`SELECT created_at, data FROM events WHERE type = ? ORDER BY seq DESC LIMIT 50`)
        .all(EVENT.CLEANUP) as { created_at: string; data: string }[]
    )
      .map((r): Record<string, unknown> => ({ at: r.created_at, ...(JSON.parse(r.data) as Record<string, unknown>) }))
      .filter((r) => r.trigger === 'retention')
      .slice(0, 10)
    return c.json({ ...retentionView(store), lastRuns: runs })
  })

  app.put('/api/retention', async (c) => {
    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
      if (typeof body !== 'object' || body === null) throw new Error()
    } catch {
      return c.json({ error: 'request body must be a JSON object' }, 400)
    }
    if (typeof body.by !== 'string' || body.by === '') return c.json({ error: 'body must include by: string' }, 400)
    if (body.includePublished !== undefined && typeof body.includePublished !== 'boolean') return c.json({ error: 'includePublished must be a boolean' }, 400)
    const daysGiven = body.days !== undefined || body.includePublished === undefined
    if (daysGiven && body.days !== null && typeof body.days !== 'number') return c.json({ error: 'days must be a number of days, or null (off)' }, 400)
    if (body.project !== undefined && typeof body.project !== 'string') return c.json({ error: 'project must be a string' }, 400)
    try {
      return c.json(
        setRetention(
          store,
          {
            ...(daysGiven ? { days: body.days as number | null } : {}),
            project: body.project as string | undefined,
            ...(body.includePublished !== undefined ? { includePublished: body.includePublished as boolean } : {}),
          },
          body.by
        )
      )
    } catch (err) {
      return bad(c, err)
    }
  })

  app.get('/api/storage', async (c) => {
    const sizes = await storageSizes(ctx)
    const names = new Map(store.projects.list({ includeArchived: true }).map((p) => [p.id, p]))
    return c.json({
      ...sizes,
      workspaces: {
        ...sizes.workspaces,
        byProject: sizes.workspaces.byProject.map((r) => ({
          ...r,
          name: r.project ? (names.get(r.project)?.name ?? r.project) : null,
          status: r.project ? (names.get(r.project)?.status ?? 'unregistered') : null,
        })),
      },
    })
  })
}
