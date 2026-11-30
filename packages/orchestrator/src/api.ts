import { readFileSync, statSync } from 'node:fs'
import { extname, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import {
  explainWaiting,
  listTrees,
  workTree,
  HandoffAuthorityError,
  TASK_STATES,
  unreportedPinnedRoles,
  VERSION_UNREPORTED,
  workerClaimant,
  TaskSpecInputSchema,
  type MaopConfig,
  type Store,
  type TaskSpecInput,
  type TaskState,
} from '@maop/core'
import type { Catalog } from '@maop/catalog'
import type { WorkerPool } from './pool.ts'
import { listPrds, prdProgress, ProgressContext } from './progress.ts'
import { localOnly } from './api.guard.ts'
import { mountMetricsRoutes } from './api.metrics.ts'
import { mountCleanupApi } from './api.cleanup.ts'
import { archivedProjects, inView, RECENT_MS, scopeNeedsYou, scopeTasks, viewScope } from './history.ts'
import { mountProjectRoutes, projectFilter } from './api.projects.ts'
import { ProjectDelivery, ResultActionError } from './delivery.ts'

export interface ApiOptions {
  config: MaopConfig
  store: Store
  catalog: Catalog
  /** The orchestrator's worker pool, when config.pool.enabled; absent otherwise. */
  pool?: WorkerPool
  /** The orchestrator's project code delivery (one is made when absent). */
  delivery?: ProjectDelivery
}

const DASHBOARD_DIR = fileURLToPath(new URL('../../dashboard/public', import.meta.url))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

const TaskPatchSchema = TaskSpecInputSchema.partial()

/** Parse the request body as a JSON object, or null when it is not one. */
async function readJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json()
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
    return body as Record<string, unknown>
  } catch {
    return null
  }
}

function serveStatic(reqPath: string): Response | null {
  let rel: string
  try {
    rel = decodeURIComponent(reqPath === '/' ? '/index.html' : reqPath)
  } catch {
    return null
  }
  // resolve + prefix check: no path may escape the dashboard public dir
  const file = resolve(DASHBOARD_DIR, '.' + normalize('/' + rel))
  if (file !== DASHBOARD_DIR && !file.startsWith(DASHBOARD_DIR + sep)) return null
  try {
    if (!statSync(file).isFile()) return null
    const body = new Uint8Array(readFileSync(file))
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    return new Response(body, { status: 200, headers: { 'content-type': type } })
  } catch {
    return null
  }
}

/** Needs-you items in one project (decisions with no task belong to "all projects" only). */
function inProject<T extends { task: { id: string } | null }>(store: Store, items: T[], project: string | undefined): T[] {
  return project ? items.filter((i) => i.task !== null && store.getTask(i.task.id)?.project === project) : items
}

export function createApp(opts: ApiOptions): Hono {
  const { store, catalog, pool } = opts
  const app = new Hono()
  // every API request must come from this machine's own origin (api.guard.ts)
  app.use('/api/*', localOnly)
  const progress = () => new ProgressContext(store, opts.config, pool)
  const delivery = opts.delivery ?? new ProjectDelivery({ store, config: opts.config })

  app.onError((err, c) => {
    // JSON errors only; never leak a stack trace to the client
    const message = err instanceof Error ? err.message : 'internal error'
    return c.json({ error: message }, 500)
  })
  app.notFound((c) => c.json({ error: 'not found' }, 404))

  // -- summary ---------------------------------------------------------------

  app.get('/api/summary', (c) => {
    const tasksByState: Record<string, number> = {}
    for (const state of TASK_STATES) tasksByState[state] = 0
    const rows = store.db.prepare(`SELECT state, COUNT(*) AS n FROM tasks GROUP BY state`).all() as {
      state: string
      n: number
    }[]
    for (const row of rows) tasksByState[row.state] = row.n
    const pending = store.db.prepare(`SELECT COUNT(*) AS n FROM decisions WHERE status = 'pending'`).get() as {
      n: number
    }
    const workers = store.listWorkers()
    const acks = store.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE state = 'presented' AND requires_ack = 1`).get() as { n: number }
    return c.json({
      tasksByState,
      pendingDecisions: pending.n,
      awaitingAck: acks.n,
      // everything that needs the owner: decisions plus required acknowledgments
      needsYou: pending.n + acks.n,
      workers: { online: workers.filter((w) => w.status === 'online').length, total: workers.length },
    })
  })

  // -- tasks -------------------------------------------------------------------

  app.get('/api/tasks', (c) => {
    const stateParam = c.req.query('state')
    let states: TaskState[] | undefined
    if (stateParam) {
      const parts = stateParam.split(',').map((s) => s.trim()).filter((s) => s !== '')
      const bad = parts.filter((s) => !(TASK_STATES as readonly string[]).includes(s))
      if (bad.length > 0) return c.json({ error: `unknown state(s): ${bad.join(', ')}` }, 400)
      states = parts as TaskState[]
    }
    return c.json(store.listTasks({ state: states, project: c.req.query('project') }))
  })

  app.post('/api/tasks', async (c) => {
    const body = await readJsonObject(c)
    if (!body) return c.json({ error: 'request body must be a JSON object' }, 400)
    const parsed = TaskSpecInputSchema.safeParse(body)
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400)
    const actor = typeof body.by === 'string' && body.by !== '' ? body.by : parsed.data.owner || 'api'
    try {
      const task = store.createTask(parsed.data, actor)
      return c.json({ ...task, handoffGaps: store.handoffGaps(task) }, 201)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/api/tasks/:id', (c) => {
    const id = c.req.param('id')
    const task = store.getTask(id)
    if (!task) return c.json({ error: 'not found' }, 404)
    const deliveries = store.listDeliveries(id)
    // the linked children's verified versions, so the parent view can show the finished work itself
    const linked: Record<string, unknown> = {}
    for (const d of deliveries) {
      for (const link of d.artifact.links ?? []) linked[link.deliveryId] = store.getDelivery(link.deliveryId) ?? null
    }
    const online = store
      .listWorkers()
      .filter((w) => w.status === 'online')
      .map((w) => workerClaimant(w, opts.config.allowSelfVerify))
    const item = store.demandSummary(task.project).items.find((i) => i.taskId === id)
    const gaps = store.handoffGaps(task)
    const ctx = progress()
    const parent = task.parentId ? store.getTask(task.parentId) : undefined
    return c.json({
      task,
      status: ctx.explain(task),
      prerequisites: ctx.prerequisites(task),
      parent: parent ? { id: parent.id, title: parent.title, state: parent.state } : null,
      prd: ctx.prdOf(task),
      handoff: { ready: gaps.length === 0, gaps },
      waitingOn: item ? explainWaiting(item, online) : null,
      claims: store.listClaims(id),
      deliveries,
      linkedDeliveries: linked,
      verifications: store.listVerifications(id),
      decisions: store.listDecisions({ taskId: id }),
      events: store.listEvents({ taskId: id, limit: 500 }),
      runs: store.listRuns({ taskId: id, limit: 20 }),
    })
  })

  // One exact delivered version, the target of a parent delivery's links.
  app.get('/api/deliveries/:id', (c) => {
    const delivery = store.getDelivery(c.req.param('id'))
    if (!delivery) return c.json({ error: 'not found' }, 404)
    const task = store.getTask(delivery.taskId)
    return c.json({
      delivery,
      task: task ? { id: task.id, title: task.title, project: task.project, state: task.state, parentId: task.parentId ?? null } : null,
      verifications: store.listVerifications(delivery.taskId).filter((v) => v.deliveryId === delivery.id),
    })
  })

  // The work tree a task belongs to (the dashboard workflow map).
  app.get('/api/tasks/:id/tree', (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    return c.json(workTree(store, store.rootOf(id).id))
  })

  app.get('/api/trees', (c) => c.json(listTrees(store)))

  // -- owner progress view ------------------------------------------------------

  // The Board in one read: every task with why it stands where it does, the
  // PRDs it belongs to, what needs the owner, and any pool problem.
  // Active by default (history.ts): current work plus what finished in the
  // last day, archived projects left out; ?history=1 shows everything.
  app.get('/api/board', (c) => {
    const ctx = progress()
    const scope = viewScope((k) => c.req.query(k))
    const archived = archivedProjects(store)
    const project = projectFilter(c) // ?project= narrows every list; '' or absent = all projects
    // newest first under the cap, so recent work is never the part that drops off
    const scoped = scopeTasks(store.listTasks({ newestFirst: true, limit: 2000, project }), scope, archived)
    const tasks = scoped.tasks.map((t) => ({ ...t, status: ctx.explain(t), prd: ctx.prdOf(t) }))
    const prds = listPrds(ctx).filter((p) => {
      if (project && p.project !== project) return false
      const t = store.getTask(p.id)
      return !t || inView(t, scope, archived)
    })
    return c.json({
      tasks,
      prds,
      needsYou: inProject(store, scopeNeedsYou(store, ctx.needsYou(), scope, archived), project),
      pool: ctx.poolProblem(),
      scope: { history: scope.history, includeArchived: scope.includeArchived, recentMs: RECENT_MS, project: project ?? '' },
      hidden: scoped.hidden,
    })
  })

  app.get('/api/prds', (c) => {
    const project = projectFilter(c)
    return c.json(listPrds(progress()).filter((p) => !project || p.project === project))
  })

  // A PRD's progress view: its annotated work tree, what needs the owner,
  // the verified results, and the pool problem holding its work. Any task id
  // in the tree resolves to its PRD.
  app.get('/api/prds/:id', (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    return c.json(prdProgress(progress(), store.rootOf(id).id))
  })

  app.get('/api/attention', (c) =>
    c.json(inProject(store, scopeNeedsYou(store, progress().needsYou(), viewScope((k) => c.req.query(k))), projectFilter(c)))
  )

  // A PRD's code result: repo, published branch, base, integrated commit,
  // diff stat (?diff=1 adds the bounded diff), verification, workspace and
  // the commands to open it; plus the owner's explicit actions on it.
  app.get('/api/prds/:id/result', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const diff = c.req.query('diff')
    return c.json(await delivery.result(id, { diff: diff === '1' || diff === 'true' }))
  })

  app.post('/api/prds/:id/result/:action', async (c) => {
    const id = c.req.param('id')
    const action = c.req.param('action')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    if (!['merge', 'push', 'remote', 'publish', 'open', 'reveal'].includes(action)) return c.json({ error: `unknown result action: ${action}` }, 404)
    const body = await readJsonObject(c)
    if (action === 'open' || action === 'reveal') {
      const app = body?.app
      if (!body || typeof body.by !== 'string' || body.by === '' || (app !== undefined && app !== 'finder' && app !== 'vscode') || (action === 'reveal' && app === undefined)) {
        return c.json({ error: `body must be { by: string, app${action === 'open' ? '?' : ''}: 'finder' | 'vscode' }` }, 400)
      }
      try {
        const out = action === 'open' ? await delivery.openLocal(id, body.by, app as 'finder' | 'vscode' | undefined) : (await delivery.reveal(id, app as 'finder' | 'vscode'), {})
        return c.json({ ...out, result: await delivery.result(id) })
      } catch (err) {
        if (err instanceof ResultActionError) return c.json({ error: err.message }, err.status)
        throw err
      }
    }
    const strOpt = (v: unknown) => v === undefined || typeof v === 'string'
    if (!body || typeof body.by !== 'string' || body.by === '' || !strOpt(body.remote) || !strOpt(body.name) || !strOpt(body.url)) {
      return c.json({ error: 'body must be { by: string, remote?: string, name?: string, url?: string }' }, 400)
    }
    try {
      // publish: the owner retries a failed publication right away
      const out =
        action === 'publish'
          ? await delivery.retryPublish(id, body.by)
          : await delivery.request(id, action as 'merge' | 'push' | 'remote', body.by, {
              remote: body.remote as string | undefined,
              name: body.name as string | undefined,
              url: body.url as string | undefined,
            })
      return c.json({ ...out, result: await delivery.result(id) })
    } catch (err) {
      if (err instanceof ResultActionError) return c.json({ error: err.message }, err.status)
      throw err
    }
  })

  app.get('/api/tasks/:id/cost', (c) => {
    const cost = store.taskCost(c.req.param('id'))
    if (!cost) return c.json({ error: 'not found' }, 404)
    return c.json(cost)
  })

  app.post('/api/tasks/:id/cancel', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (!body || typeof body.reason !== 'string' || typeof body.by !== 'string' || body.by === '') {
      return c.json({ error: 'body must be { reason: string, by: string }' }, 400)
    }
    const task = store.cancelTask(id, body.by, body.reason)
    if (!task) return c.json({ error: 'task is already in a terminal state' }, 409)
    return c.json(task)
  })

  app.post('/api/tasks/:id/ack', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (!body || typeof body.by !== 'string' || body.by === '') {
      return c.json({ error: 'body must be { by: string }' }, 400)
    }
    const task = store.acknowledgeTask(id, body.by)
    if (!task) return c.json({ error: 'task is not awaiting acknowledgment' }, 409)
    return c.json(task)
  })

  app.post('/api/tasks/:id/revise', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (
      !body ||
      typeof body.patch !== 'object' || body.patch === null || Array.isArray(body.patch) ||
      typeof body.reason !== 'string' ||
      typeof body.by !== 'string' || body.by === ''
    ) {
      return c.json({ error: 'body must be { patch: object, reason: string, by: string }' }, 400)
    }
    const patch = TaskPatchSchema.safeParse(body.patch)
    if (!patch.success) return c.json({ error: patch.error.message }, 400)
    try {
      const task = store.reviseTask(id, patch.data as Partial<TaskSpecInput>, body.reason, body.by)
      if (!task) return c.json({ error: 'task is in a terminal state and cannot be revised' }, 409)
      return c.json(task)
    } catch (err) {
      if (err instanceof HandoffAuthorityError) return c.json({ error: err.message }, 403)
      throw err
    }
  })

  // Send a planned task back to planning with its work tree intact (after a
  // planning stop, or to add work its own criteria showed missing).
  app.post('/api/tasks/:id/replan', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (!body || typeof body.reason !== 'string' || typeof body.by !== 'string' || body.by === '') {
      return c.json({ error: 'body must be { reason: string, by: string }' }, 400)
    }
    const refusal = store.replanRefusal(id, body.by)
    if (refusal) return c.json({ error: refusal }, refusal.startsWith('only the owner') ? 403 : 409)
    const task = store.requestReplan(id, body.by, body.reason)
    if (!task) return c.json({ error: 'task cannot be replanned' }, 409)
    return c.json(task)
  })

  // The owner's exit from an integration conflict: replace a conflicting
  // verified child with a new task that starts from the other children's
  // verified commits (GitDeliveries.reworkConflictChild).
  app.post('/api/tasks/:id/rework', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (!body || typeof body.by !== 'string' || body.by === '') return c.json({ error: 'body must be { by: string }' }, 400)
    try {
      return c.json(store.git.reworkConflictChild(id, body.by))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return c.json({ error: message }, message.startsWith('only the owner') ? 403 : 409)
    }
  })

  // The owner confirms acceptance criteria on a traceable revision, keeping
  // claims, checkpoints and saved output (legacy work recorded without them).
  app.post('/api/tasks/:id/confirm-criteria', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (!body || !Array.isArray(body.criteria) || !body.criteria.every((x) => typeof x === 'string') || typeof body.by !== 'string' || body.by === '') {
      return c.json({ error: 'body must be { criteria: string[], by: string }' }, 400)
    }
    try {
      const task = store.confirmCriteria(id, body.criteria as string[], body.by)
      if (!task) return c.json({ error: 'task is in a terminal state' }, 409)
      return c.json(task)
    } catch (err) {
      if (err instanceof HandoffAuthorityError) return c.json({ error: err.message }, 403)
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  // -- decisions ----------------------------------------------------------------

  app.get('/api/decisions', (c) => {
    const status = c.req.query('status')
    if (status !== undefined && status !== 'pending' && status !== 'approved' && status !== 'denied') {
      return c.json({ error: `unknown status: ${status}` }, 400)
    }
    return c.json(store.listDecisions({ status }))
  })

  app.post('/api/decisions/:id/resolve', async (c) => {
    const id = c.req.param('id')
    if (!store.getDecision(id)) return c.json({ error: 'not found' }, 404)
    const body = await readJsonObject(c)
    if (
      !body ||
      (body.status !== 'approved' && body.status !== 'denied') ||
      typeof body.by !== 'string' || body.by === '' ||
      (body.note !== undefined && typeof body.note !== 'string')
    ) {
      return c.json({ error: "body must be { status: 'approved'|'denied', by: string, note?: string }" }, 400)
    }
    const decision = store.resolveDecision(id, body.status, body.by, body.note)
    if (!decision) return c.json({ error: 'decision is no longer pending' }, 409)
    return c.json(decision)
  })

  // -- workers, events, roles ------------------------------------------------------

  // needsUpgrade: pinned roles a worker runs but reports no version for — it
  // cannot claim them until restarted or upgraded
  app.get('/api/workers', (c) => {
    const pins = new Map(store.listRolePins().map((p) => [p.name, p.version]))
    return c.json(
      store.listWorkers().map((w) => {
        const roles = unreportedPinnedRoles(workerClaimant(w), pins)
        return { ...w, needsUpgrade: roles.length ? { message: VERSION_UNREPORTED, roles } : null }
      })
    )
  })

  // PoolStatus when a pool exists. Without one (pool disabled, or an app
  // constructed without the orchestrator) the response keeps the SAME shape
  // with inert values: { enabled:false, maxWorkers:0, runner:null, managed:[],
  // blocked:null, blockedKind:null, nextProbeAt:null, unservable:[] } — clients never need a
  // second schema for "pool off".
  app.get('/api/pool', (c) =>
    c.json(
      pool
        ? pool.status()
        : {
            enabled: false,
            maxWorkers: 0,
            runner: null,
            managed: [],
            blocked: null,
            blockedKind: null,
            nextProbeAt: null,
            unservable: [],
          }
    )
  )

  app.get('/api/events', (c) => {
    const afterSeqRaw = c.req.query('afterSeq')
    const limitRaw = c.req.query('limit')
    const afterSeq = afterSeqRaw !== undefined ? Number.parseInt(afterSeqRaw, 10) : undefined
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined
    if ((afterSeqRaw !== undefined && Number.isNaN(afterSeq)) || (limitRaw !== undefined && Number.isNaN(limit))) {
      return c.json({ error: 'afterSeq and limit must be integers' }, 400)
    }
    return c.json(store.listEvents({ afterSeq, limit, taskId: c.req.query('taskId') }))
  })

  app.get('/api/roles', (c) =>
    c.json(
      catalog.listRoles().map((role) => ({
        name: role.config.name,
        version: role.version,
        description: role.config.description,
        model: role.config.model ?? null,
        verifyRole: role.config.verifyRole,
        pinned: store.getRolePin(role.config.name)?.version === role.version,
      }))
    )
  )

  // -- metrics ---------------------------------------------------------------

  app.get('/api/metrics', (c) => {
    const sinceRaw = c.req.query('since')
    if (sinceRaw !== undefined && Number.isNaN(Date.parse(sinceRaw))) {
      return c.json({ error: 'since must be a parseable date string' }, 400)
    }
    // The store compares `since` lexically against ISO-UTC created_at values,
    // so any accepted form (offset timestamps, 'Nov 29 2026', '11/29/2026')
    // must be normalized to that exact representation first.
    const since = sinceRaw !== undefined ? new Date(sinceRaw).toISOString() : undefined
    return c.json({
      roles: store.roleStats({ since }),
      recentRuns: store.listRuns({ limit: 50 }),
    })
  })
  mountMetricsRoutes(app, store)

  // -- SSE event stream ------------------------------------------------------------

  app.get('/api/stream', (c) =>
    streamSSE(c, async (stream) => {
      const row = store.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events`).get() as { maxSeq: number }
      let afterSeq = row.maxSeq
      let lastPing = Date.now()
      let aborted = false
      stream.onAbort(() => {
        aborted = true
      })
      await stream.write(': connected\n\n')
      while (!aborted && !stream.aborted) {
        try {
          const events = store.listEvents({ afterSeq, limit: 500 })
          for (const event of events) {
            afterSeq = Math.max(afterSeq, event.seq)
            await stream.writeSSE({ event: 'maop', data: JSON.stringify(event) })
          }
          if (Date.now() - lastPing >= 15_000) {
            await stream.write(': ping\n\n')
            lastPing = Date.now()
          }
        } catch {
          break // client went away mid-write
        }
        await stream.sleep(1000)
      }
    })
  )

  // -- cleanup, retention, storage (api.cleanup.ts) -----------------------------------

  mountCleanupApi(app, { config: opts.config, store })
  // -- projects, settings, intake and release (api.projects.ts) ---------------------

  mountProjectRoutes(app, { config: opts.config, store, progress })

  // -- static dashboard (must stay last: catch-all) ----------------------------------

  app.get('*', (c) => {
    const res = serveStatic(c.req.path)
    return res ?? c.json({ error: 'not found' }, 404)
  })

  return app
}
