/**
 * Project administration shared by the CLI (`maop projects …`) and the API
 * (`/api/projects…`): how a project is described (repository health, branch,
 * head, uncommitted changes, unfinished work), and the owner operations on
 * the registry that need more than one registry call — relink (with the same
 * checks as opening a repository), the default project, the Projects folder.
 *
 * Setup itself (open / clone / create) is projects.ts.
 */
import { existsSync, statSync } from 'node:fs'
import { displayPath, expandPath, previewProjectSetup, repoStatus, type SetupContext, type SetupProblem } from './projects.ts'
import { SETTING, type Project, type ProjectRegistry } from './registry.ts'

export type ProjectHealth = 'ok' | 'no-repo' | 'missing' | 'not-a-repo' | 'no-commits'

export interface ProjectView extends Project {
  displayPath: string
  isDefault: boolean
  /** Tasks not in a terminal state. */
  unfinished: number
  health: ProjectHealth
  /** What is wrong with the repository, in the owner's words (null when healthy or no repository). */
  healthMessage: string | null
  repo: { branch: string | null; head: string | null; short: string | null; dirtyCount: number; hasCommits: boolean; remotes: { name: string; url: string }[] } | null
}

/** The default project id the owner set, or null. */
export function defaultProjectSetting(registry: ProjectRegistry): string | null {
  return registry.getSetting(SETTING.DEFAULT_PROJECT)
}

/** A project with its repository status and unfinished work (reads Git; never writes). */
export async function describeProject(registry: ProjectRegistry, project: Project, defaultId: string | null = defaultProjectSetting(registry)): Promise<ProjectView> {
  const view: ProjectView = {
    ...project,
    displayPath: displayPath(project.path),
    isDefault: defaultId === project.id,
    unfinished: registry.activeTaskCount(project.id),
    health: 'no-repo',
    healthMessage: null,
    repo: null,
  }
  if (!project.path) return view
  const r = await repoStatus(project.path)
  view.repo = { branch: r.branch, head: r.head, short: r.head ? r.head.slice(0, 7) : null, dirtyCount: r.dirtyCount, hasCommits: r.hasCommits, remotes: r.remotes }
  if (!r.exists) {
    view.health = 'missing'
    view.healthMessage = `Repository not found at ${view.displayPath}. If it moved, relink the project to its new location.`
  } else if (!r.isRepo) {
    view.health = 'not-a-repo'
    view.healthMessage = `${view.displayPath} is no longer a Git repository root. Relink the project to the repository.`
  } else if (!r.hasCommits) {
    view.health = 'no-commits'
    view.healthMessage = 'The repository has no commits yet: commit something so agents have a base to start from.'
  } else view.health = 'ok'
  return view
}

/** Every project (active, or all with includeArchived), described. */
export async function describeProjects(registry: ProjectRegistry, opts: { includeArchived?: boolean } = {}): Promise<ProjectView[]> {
  const def = defaultProjectSetting(registry)
  return Promise.all(registry.list(opts).map((p) => describeProject(registry, p, def)))
}

export interface RelinkPreview {
  ok: boolean
  id: string
  /** The resolved repository path the project would point at. */
  path: string | null
  actions: string[]
  problems: SetupProblem[]
  warnings: string[]
}

/**
 * Preview attaching or replacing a project's repository path: the same checks
 * as opening a repository (must exist, be a repository root, not be another
 * project or inside one, not be inside MAOP's workspaces). No side effects.
 */
export async function previewRelink(ctx: SetupContext, id: string, path: string): Promise<RelinkPreview> {
  const project = ctx.registry.get(id)
  if (!project) {
    return { ok: false, id, path: null, actions: [], problems: [{ code: 'missing-path', message: `unknown project "${id}"` }], warnings: [] }
  }
  const p = await previewProjectSetup(ctx, { mode: 'open', path })
  const warnings = p.warnings.filter((w) => !w.startsWith('A project id'))
  // its own (old) path never counts as "inside another project"
  const problems = p.problems.filter((x) => !(x.code === 'inside-project' && project.path && x.message.includes(`(${project.path})`)))
  if (p.existing) {
    if (p.existing.id === id) return { ok: true, id, path: p.path, actions: [`Project "${project.name}" already points at ${displayPath(p.path)}; nothing to do`], problems: [], warnings }
    problems.push({ code: 'path-exists', message: `${displayPath(p.path)} is already project "${p.existing.name}"`, hint: 'choose another repository, or use that project' })
  }
  const unfinished = ctx.registry.activeTaskCount(id)
  if (unfinished > 0 && project.path) {
    warnings.push(`${unfinished} unfinished task(s) were recorded against ${displayPath(project.path)}; their code work continues in the new repository, and drafts pick up the new path when released.`)
  }
  const ok = problems.length === 0
  const actions = ok
    ? [project.path ? `Point project "${project.name}" at ${displayPath(p.path)} instead of ${displayPath(project.path)} (nothing is copied or changed)` : `Give project "${project.name}" the repository at ${displayPath(p.path)} (nothing is copied or changed)`]
    : []
  return { ok, id, path: p.path, actions, problems, warnings }
}

export class ProjectOpError extends Error {
  constructor(
    message: string,
    readonly problems: SetupProblem[] = [],
    readonly preview?: RelinkPreview
  ) {
    super(message)
    this.name = 'ProjectOpError'
  }
}

/** Relink: re-previews, refuses (ProjectOpError) on any problem, then records the new path and origin. */
export async function relinkProject(ctx: SetupContext, id: string, path: string, actor: string): Promise<{ project: Project; preview: RelinkPreview }> {
  const preview = await previewRelink(ctx, id, path)
  if (!preview.ok || !preview.path) throw new ProjectOpError(preview.problems.map((p) => p.message).join('; ') || 'relink refused', preview.problems, preview)
  const cur = ctx.registry.get(id)!
  if (cur.path === preview.path) return { project: cur, preview }
  const r = await repoStatus(preview.path)
  const remoteUrl = r.remotes.find((x) => x.name === 'origin')?.url ?? r.remotes[0]?.url ?? cur.remoteUrl
  const project = ctx.registry.update(id, { path: preview.path, remoteUrl }, actor)
  return { project, preview }
}

/** Set (or with null clear) the default project. Refuses an unknown or archived project. */
export function setDefaultProject(registry: ProjectRegistry, id: string | null, actor: string): void {
  if (id !== null) {
    const p = registry.get(id)
    if (!p) throw new ProjectOpError(`unknown project "${id}"`)
    if (p.status === 'archived') throw new ProjectOpError(`project "${id}" is archived; unarchive it before making it the default`)
  }
  registry.setSetting(SETTING.DEFAULT_PROJECT, id, actor)
}

/**
 * Set (or with null clear) the Projects folder. The folder need not exist
 * yet (clone and create make it on first use), but it must not be a file.
 * Returns the stored absolute path and any warning.
 */
export function setProjectsFolder(registry: ProjectRegistry, folder: string | null, actor: string, cwd?: string): { path: string | null; warnings: string[] } {
  if (folder === null || folder.trim() === '') {
    registry.setSetting(SETTING.PROJECTS_FOLDER, null, actor)
    return { path: null, warnings: [] }
  }
  const path = expandPath(folder, cwd)
  const warnings: string[] = []
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) throw new ProjectOpError(`${displayPath(path)} is a file, not a folder`)
  } else warnings.push(`${displayPath(path)} does not exist yet; it is created when the first project is cloned or created there.`)
  registry.setSetting(SETTING.PROJECTS_FOLDER, path, actor)
  return { path, warnings }
}
