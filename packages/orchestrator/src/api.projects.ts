/**
 * Projects, owner settings, intake and release over HTTP — the dashboard's
 * side of the same rules the CLI calls (@maop/core projects.ts, project-ops.ts,
 * intake.ts). Nothing here re-implements a rule: every route validates its
 * input (zod), calls the shared function, and turns a refusal into JSON with
 * the problems and their hints.
 *
 *   GET    /api/projects[?all=1]          projects with repository status, unfinished work, PRD counts
 *   GET    /api/projects/:id
 *   POST   /api/projects/preview          { mode, path?, url?, name? } → SetupPreview (no side effects)
 *   POST   /api/projects                  same body + by → set up (open / clone / create)
 *   PATCH  /api/projects/:id              { name?, path?, retentionDays?, dryRun?, by } (path = relink)
 *   POST   /api/projects/:id/archive      { by } (refused while work is unfinished)
 *   POST   /api/projects/:id/unarchive    { by }
 *   GET    /api/settings                  { projectsFolder, defaultProject, … }
 *   PUT    /api/settings                  { projectsFolder?, defaultProject?, by }
 *   GET    /api/release-target?project=   where a release into a project would land
 *   POST   /api/intake/preview            { markdown, project?, … } → parsed handoff, gaps, target
 *   POST   /api/intake                    { markdown, project?, release, by, … } → draft or released PRD
 *   GET    /api/tasks/:id/release         a draft's release target, gaps and problems
 *   POST   /api/tasks/:id/release         { by } → release the draft, pinning the base now
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  describeProject,
  describeProjects,
  displayPath,
  draftReleaseTarget,
  HandoffAuthorityError,
  intakeDocument,
  IntakeError,
  previewIntake,
  previewProjectSetup,
  previewRelink,
  ProjectOpError,
  projectsFolder,
  ProjectSetupError,
  relinkProject,
  releaseDraft,
  releaseTarget,
  setDefaultProject,
  setProjectsFolder,
  setupProject,
  SETTING,
  type MaopConfig,
  type ProjectView,
  type SetupContext,
  type Store,
} from '@maop/core'
import type { ProgressContext } from './progress.ts'
import { listPrds } from './progress.ts'

export interface ProjectRoutesOptions {
  config: MaopConfig
  store: Store
  progress: () => ProgressContext
}

const By = z.string().trim().min(1, 'by (the acting human) is required')

const SetupBody = z.object({
  mode: z.enum(['open', 'clone', 'create']),
  path: z.string().max(4096).optional(),
  url: z.string().max(4096).optional(),
  name: z.string().max(200).optional(),
})

const PatchBody = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    path: z.string().min(1).max(4096).optional(),
    retentionDays: z.number().int().min(1).nullable().optional(),
    dryRun: z.boolean().optional(),
    by: By,
  })
  .refine((b) => b.name !== undefined || b.path !== undefined || b.retentionDays !== undefined, 'nothing to change: give name, path or retentionDays')

const ByBody = z.object({ by: By })

const SettingsBody = z
  .object({
    projectsFolder: z.string().max(4096).nullable().optional(),
    defaultProject: z.string().max(200).nullable().optional(),
    by: By,
  })
  .refine((b) => b.projectsFolder !== undefined || b.defaultProject !== undefined, 'nothing to change: give projectsFolder or defaultProject')

const IntakeBody = z.object({
  markdown: z.string().max(2_000_000),
  fileName: z.string().max(255).optional(),
  project: z.string().max(200).optional(),
  title: z.string().max(500).optional(),
  outcome: z.string().max(20_000).optional(),
  owner: z.string().max(200).optional(),
  criteria: z.array(z.string().max(2000)).max(200).optional(),
  release: z.boolean().optional(),
  by: z.string().optional(),
})

async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    return null
  }
}

function invalid(c: Context, err: z.ZodError) {
  const problems = err.issues.map((i) => ({ code: 'invalid', message: `${i.path.join('.') || 'body'}: ${i.message}` }))
  return c.json({ error: problems.map((p) => p.message).join('; '), problems }, 400)
}

/** "human:<name>" for a bare name, unchanged when it already names a kind. */
function actor(by: string): string {
  return by.includes(':') ? by : `human:${by}`
}

/** The `?project=` list filter: '' or absent = all projects. */
export function projectFilter(c: Context): string | undefined {
  const p = c.req.query('project')?.trim()
  return p ? p : undefined
}

export function mountProjectRoutes(app: Hono, opts: ProjectRoutesOptions): void {
  const { store, config } = opts
  const registry = store.projects
  // the configured project always exists, even before it has a task
  registry.registerLegacy(config.project)
  const setupCtx = (): SetupContext => ({ registry, workspacesDir: config.workspacesDir, maopRoot: config.root, cwd: config.root })

  /** PRD and draft counts per project, from the same PRD list the Board shows. */
  const prdCounts = (): Map<string, { prds: number; drafts: number; activePrds: number }> => {
    const out = new Map<string, { prds: number; drafts: number; activePrds: number }>()
    for (const p of listPrds(opts.progress())) {
      const n = out.get(p.project) ?? { prds: 0, drafts: 0, activePrds: 0 }
      n.prds += 1
      if (p.state === 'intake') n.drafts += 1
      else if (p.result === 'pending') n.activePrds += 1
      out.set(p.project, n)
    }
    return out
  }
  const withCounts = (v: ProjectView, counts: ReturnType<typeof prdCounts>) => ({ ...v, ...(counts.get(v.id) ?? { prds: 0, drafts: 0, activePrds: 0 }) })

  const settings = () => {
    const folder = projectsFolder(registry)
    return {
      projectsFolder: folder,
      projectsFolderDisplay: folder ? displayPath(folder) : null,
      suggestedProjectsFolder: '~/Projects',
      defaultProject: registry.getSetting(SETTING.DEFAULT_PROJECT),
      /** What intake selects when no default is set. */
      fallbackProject: config.project,
    }
  }

  // -- projects ----------------------------------------------------------------

  app.get('/api/projects', async (c) => {
    const all = c.req.query('all') === '1' || c.req.query('all') === 'true'
    const views = await describeProjects(registry, { includeArchived: all })
    const counts = prdCounts()
    return c.json({ ...settings(), projects: views.map((v) => withCounts(v, counts)) })
  })

  app.post('/api/projects/preview', async (c) => {
    const parsed = SetupBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    return c.json(await previewProjectSetup(setupCtx(), parsed.data))
  })

  app.post('/api/projects', async (c) => {
    const parsed = SetupBody.extend({ by: By }).safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const { by, ...input } = parsed.data
    try {
      const { project, created, preview } = await setupProject(setupCtx(), input, actor(by))
      return c.json({ project: withCounts(await describeProject(registry, project), prdCounts()), created, preview }, created ? 201 : 200)
    } catch (err) {
      if (err instanceof ProjectSetupError) return c.json({ error: err.message, problems: err.preview.problems, preview: err.preview }, 422)
      throw err
    }
  })

  app.get('/api/projects/:id', async (c) => {
    const p = registry.get(c.req.param('id'))
    if (!p) return c.json({ error: `unknown project "${c.req.param('id')}"` }, 404)
    return c.json(withCounts(await describeProject(registry, p), prdCounts()))
  })

  app.patch('/api/projects/:id', async (c) => {
    const id = c.req.param('id')
    if (!registry.get(id)) return c.json({ error: `unknown project "${id}"` }, 404)
    const parsed = PatchBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const b = parsed.data
    let preview
    if (b.path !== undefined) {
      preview = await previewRelink(setupCtx(), id, b.path)
      if (b.dryRun) return c.json({ preview })
      if (!preview.ok) return c.json({ error: preview.problems.map((p) => p.message).join('; '), problems: preview.problems, preview }, 422)
    } else if (b.dryRun) return c.json({ preview: null })
    try {
      if (b.path !== undefined) await relinkProject(setupCtx(), id, b.path, actor(b.by))
      if (b.name !== undefined || b.retentionDays !== undefined) {
        registry.update(id, { ...(b.name !== undefined ? { name: b.name } : {}), ...(b.retentionDays !== undefined ? { retentionDays: b.retentionDays } : {}) }, actor(b.by))
      }
    } catch (err) {
      if (err instanceof ProjectOpError) return c.json({ error: err.message, problems: err.problems, preview: err.preview }, 422)
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
    return c.json({ project: withCounts(await describeProject(registry, registry.get(id)!), prdCounts()), preview: preview ?? null })
  })

  app.post('/api/projects/:id/archive', async (c) => {
    const id = c.req.param('id')
    const cur = registry.get(id)
    if (!cur) return c.json({ error: `unknown project "${id}"` }, 404)
    const parsed = ByBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const unfinished = registry.activeTaskCount(id)
    if (unfinished > 0) {
      const message = `"${cur.name}" has ${unfinished} unfinished task(s), so it cannot be archived yet`
      return c.json({ error: message, problems: [{ code: 'unfinished', message, hint: 'finish or cancel that work first; archiving never stops running work' }], unfinished }, 409)
    }
    const p = registry.archive(id, actor(parsed.data.by))
    // an archived project is never the default
    if (registry.getSetting(SETTING.DEFAULT_PROJECT) === id) registry.setSetting(SETTING.DEFAULT_PROJECT, null, actor(parsed.data.by))
    return c.json({ project: p })
  })

  app.post('/api/projects/:id/unarchive', async (c) => {
    const id = c.req.param('id')
    if (!registry.get(id)) return c.json({ error: `unknown project "${id}"` }, 404)
    const parsed = ByBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    return c.json({ project: registry.unarchive(id, actor(parsed.data.by)) })
  })

  // -- settings ----------------------------------------------------------------

  app.get('/api/settings', (c) => c.json(settings()))

  app.put('/api/settings', async (c) => {
    const parsed = SettingsBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const b = parsed.data
    const warnings: string[] = []
    try {
      if (b.projectsFolder !== undefined) warnings.push(...setProjectsFolder(registry, b.projectsFolder, actor(b.by), config.root).warnings)
      if (b.defaultProject !== undefined) setDefaultProject(registry, b.defaultProject || null, actor(b.by))
    } catch (err) {
      if (err instanceof ProjectOpError) return c.json({ error: err.message, problems: [{ code: 'invalid', message: err.message }] }, 422)
      throw err
    }
    return c.json({ ...settings(), warnings })
  })

  // -- intake and release -------------------------------------------------------

  app.get('/api/release-target', async (c) => {
    const id = c.req.query('project')?.trim() || undefined
    const { draft, target } = await previewIntake(store, config, { text: '', project: id })
    return c.json({ ...target, projectId: draft.project })
  })

  app.post('/api/intake/preview', async (c) => {
    const parsed = IntakeBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const b = parsed.data
    const { draft, target } = await previewIntake(store, config, {
      text: b.markdown,
      fileName: b.fileName,
      project: b.project,
      title: b.title || undefined,
      outcome: b.outcome,
      owner: b.owner ? actor(b.owner) : '',
      criteria: b.criteria,
    })
    return c.json({ draft, target })
  })

  app.post('/api/intake', async (c) => {
    const parsed = IntakeBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    const b = parsed.data
    if (!b.by?.trim()) return c.json({ error: 'by (the acting human) is required', problems: [{ code: 'invalid', message: 'by is required' }] }, 400)
    try {
      const r = await intakeDocument(
        store,
        config,
        {
          text: b.markdown,
          fileName: b.fileName,
          project: b.project,
          title: b.title || undefined,
          outcome: b.outcome,
          owner: b.owner ? actor(b.owner) : '',
          criteria: b.criteria,
          dispatch: b.release === true,
        },
        actor(b.by)
      )
      return c.json({ task: r.task, target: r.target, released: r.released, gaps: r.draft.gaps }, 201)
    } catch (err) {
      if (err instanceof IntakeError) return c.json({ error: err.message, problems: err.problems, gaps: err.gaps, target: err.target ?? null }, 422)
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/api/tasks/:id/release', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const { task, target, gaps, problems } = await draftReleaseTarget(store, id)
    return c.json({ task: { id: task.id, title: task.title, state: task.state, project: task.project }, target, gaps, problems, ok: problems.length === 0 })
  })

  app.post('/api/tasks/:id/release', async (c) => {
    const id = c.req.param('id')
    if (!store.getTask(id)) return c.json({ error: 'not found' }, 404)
    const parsed = ByBody.safeParse(await body(c))
    if (!parsed.success) return invalid(c, parsed.error)
    try {
      const { task, target } = await releaseDraft(store, id, actor(parsed.data.by))
      return c.json({ task, target })
    } catch (err) {
      if (err instanceof IntakeError) return c.json({ error: err.message, problems: err.problems, gaps: err.gaps, target: err.target ?? null }, 422)
      if (err instanceof HandoffAuthorityError) return c.json({ error: err.message }, 403)
      throw err
    }
  })
}
