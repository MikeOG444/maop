/**
 * Cleanup: preview, then apply, the removal of what MAOP no longer needs —
 * old terminal task records, stale worker entries, and reclaimable
 * workspaces — per project and age, plus database and workspace sizes and
 * the retention settings that apply it on a schedule.
 *
 * The owner's rule: anything we keep is useful, and anything finished is
 * purgeable. What is never removed:
 *   - active work (any non-terminal task, its records and its workspace);
 *   - records still needed: everything Store.purge's shared eligibility
 *     (purge.ts) rescues — pending decisions, active claims, unresolved
 *     external actions, live children/dependents/supersession pointers, and
 *     deliveries linked by a surviving task's result;
 *   - a workspace holding the only copy of a commit: every ref tip (branches,
 *     tags, stash, other remotes — not refs/remotes/origin/*, which mirror
 *     the source), HEAD, recent reflog entries, and every commit a delivery
 *     of its task recorded, must be *reachable from a ref* of the project
 *     repository (project.path) or the project's MAOP hub
 *     (<workspacesDir>/_hub/<projectId>.git). Mere existence as an object is
 *     not enough (an unreachable object is garbage-collected). When the hub
 *     exists, apply first saves the remaining tips into it under
 *     refs/maop/rescue/<dirName>/<n>; without a hub the workspace is kept;
 *   - a workspace with uncommitted changes (tracked or untracked, outside
 *     .maop/), except MAOP's own rebuilt verify checkouts;
 *   - a directory with no task record and no repository that is not empty:
 *     it may be the owner's folder, not a MAOP workspace;
 *   - directories whose name starts with `_` or `.` (the hub lives there),
 *     anything that is not a plain directory, and any project's own checkout.
 *
 * Apply never trusts a preview: it recomputes everything, and the record
 * deletion re-evaluates eligibility inside its own transaction.
 */
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { newId, nowIso } from './ids.ts'
import { PURGE_DEFAULT_STATES, publishedResults, purgedBeforeKey, validatePurgeStates } from './purge.ts'
import { SETTING, type Project } from './registry.ts'
import type { Store } from './store.ts'
import { EVENT, type PurgeResult, TERMINAL_STATES, type TaskState } from './types.ts'

export { PURGE_DEFAULT_STATES, PURGEABLE_STATES } from './purge.ts'

const execFileP = promisify(execFile)
const GIT_TIMEOUT_MS = 15_000
/** More refs than this in one workspace: too many to check, so it is kept. */
const MAX_TIPS = 200
/** Reflog entries considered per workspace; a longer reflog keeps the workspace. */
const MAX_REFLOG = 1000
const DAY_MS = 86_400_000
export const DEFAULT_CLEANUP_AGE_MS = 30 * DAY_MS

export interface CleanupContext {
  store: Store
  workspacesDir: string
  dbPath: string
}

export interface CleanupInput {
  /** Limit to one project (records, workspaces, and workers registered for it). */
  project?: string
  /** Cutoff ISO timestamp; wins over olderThanMs. */
  before?: string
  /** Cutoff as an age; default 30 days. */
  olderThanMs?: number
  /** Terminal states eligible (default done, canceled, superseded; failed only when named). */
  states?: TaskState[]
  /** Task records (default true). */
  records?: boolean
  /** Stale worker entries (default false). */
  workers?: boolean
  /** Offline workers whose last heartbeat is older than this; default = the cutoff age. */
  staleWorkerAgeMs?: number
  /** Workspace directories (default false). */
  workspaces?: boolean
  /** Also forget PRD trees whose verified result was published (default false: they are kept). */
  includePublished?: boolean
  /** Compute database and workspace sizes (default true). */
  sizes?: boolean
  /** Apply only: run VACUUM afterwards. */
  vacuum?: boolean
  /** Clock override (tests). */
  now?: number
}

/** A bad cleanup request (unknown project, bad states or dates): callers report it as a 400 / CLI error. */
export class CleanupInputError extends Error {}

export interface CleanupTaskItem {
  id: string
  title: string
  state: TaskState
  project: string
  parentId: string | null
  updatedAt: string
  bucket: string
}

export interface CleanupSkip extends CleanupTaskItem {
  reason: string
}

export interface CleanupWorkspace {
  name: string
  path: string
  taskId: string | null
  kind: 'execute' | 'verify' | 'integrate'
  project: string | null
  bytes: number
  /** The task's last update, or the directory's mtime when its task is gone. */
  agedFrom: string
  bucket: string
  reclaimable: boolean
  /** Why it is kept (null when reclaimable). */
  reason: string | null
  /** Commits only this workspace holds (why it is kept). */
  uniqueCommits?: { sha: string; ref: string }[]
  /** Commits apply saves into the project's MAOP hub (refs/maop/rescue/…) before removing it. */
  rescue?: { sha: string; ref: string }[]
}

export interface CleanupWorker {
  id: string
  name: string
  heartbeatAt: string
  projects: string[]
  removable: boolean
  reason: string | null
}

export interface AgeBucket {
  label: string
  tasks: number
  workspaces: number
  workspaceBytes: number
}

export interface CleanupGroup {
  /** null = workspaces no task or project could be attributed to. */
  project: string | null
  name: string
  status: 'active' | 'archived' | 'unregistered'
  /** Non-terminal tasks kept as active work. */
  activeTasks: number
  buckets: AgeBucket[]
  tasks: CleanupTaskItem[]
  skipped: CleanupSkip[]
  workspaces: CleanupWorkspace[]
  reclaimableBytes: number
  /**
   * includePublished only: published results whose records this cleanup
   * forgets. Their branches stay in the repository; MAOP just no longer
   * knows about them (`maop result` will say "no task").
   */
  publishedForgotten: { id: string; title: string; branch: string | null }[]
}

export interface StorageSizes {
  database: { path: string; bytes: number; walBytes: number; totalBytes: number }
  workspaces: {
    dir: string
    totalBytes: number
    hubBytes: number
    byProject: { project: string | null; count: number; bytes: number }[]
  }
}

export interface CleanupPreview {
  generatedAt: string
  cutoff: string
  states: TaskState[]
  project: string | null
  include: { records: boolean; workers: boolean; workspaces: boolean; published: boolean }
  workerCutoff: string | null
  groups: CleanupGroup[]
  /** Rows per table the record purge would delete. */
  counts: Record<string, number>
  workers: CleanupWorker[]
  storage: StorageSizes | null
  totals: {
    tasks: number
    skipped: number
    rows: number
    workers: number
    workspaces: number
    workspaceBytes: number
    keptWorkspaces: number
  }
}

export interface CleanupApplyResult {
  preview: CleanupPreview
  purge: PurgeResult | null
  removedWorkers: string[]
  removedWorkspaces: { path: string; bytes: number }[]
  /** Workspaces the preview listed but apply re-checked and kept. */
  keptAtApply: { path: string; reason: string }[]
  /** Commits saved into a project hub (refs/maop/rescue/…) before their workspace was removed. */
  rescued: { path: string; refs: string[] }[]
  freedBytes: number
  vacuumed: boolean
}

// -- helpers -------------------------------------------------------------------

const BUCKETS: { label: string; maxDays: number }[] = [
  { label: 'under 1 day', maxDays: 1 },
  { label: '1–7 days', maxDays: 7 },
  { label: '7–30 days', maxDays: 30 },
  { label: '30–90 days', maxDays: 90 },
  { label: '90+ days', maxDays: Infinity },
]
export const AGE_BUCKETS = BUCKETS.map((b) => b.label)

function bucketOf(iso: string, now: number): string {
  const days = (now - Date.parse(iso)) / DAY_MS
  return (BUCKETS.find((b) => days < b.maxDays) ?? BUCKETS.at(-1)!).label
}

/** "30d" / "12h" / "15m" → ms; throws CleanupInputError otherwise. */
export function parseAge(raw: string): number {
  const m = /^(\d+)([dhm])$/.exec(raw.trim())
  if (!m) throw new CleanupInputError(`age expects <N>d, <N>h or <N>m (e.g. 30d), got '${raw}'`)
  const unit = m[2] === 'd' ? DAY_MS : m[2] === 'h' ? 3_600_000 : 60_000
  return Number(m[1]) * unit
}

function cutoffFrom(now: number, ms: number): string {
  const d = new Date(now - ms)
  if (Number.isNaN(d.getTime())) throw new CleanupInputError('age is too large: the cutoff is before the beginning of time')
  return d.toISOString()
}

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  })
  return stdout
}

/** git with `input` on stdin. */
async function gitInput(args: string[], input: string): Promise<string> {
  const p = execFileP('git', args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  })
  p.child.stdin?.end(input)
  return (await p).stdout
}

async function gitOk(args: string[]): Promise<boolean> {
  try {
    await git(args)
    return true
  } catch {
    return false
  }
}

/** The absolute git dir of a repository root, or null when `path` is not one (never an enclosing repo). */
async function repoGitDir(path: string): Promise<string | null> {
  try {
    if (!existsSync(path)) return null
    const top = (await git(['-C', path, 'rev-parse', '--show-toplevel'])).trim()
    if (realpathSync.native(top) !== realpathSync.native(path)) return null
    return (await git(['-C', path, 'rev-parse', '--absolute-git-dir'])).trim()
  } catch {
    return null
  }
}

/** A bare repository (the hub), or null. */
async function bareGitDir(path: string): Promise<string | null> {
  if (!existsSync(path)) return null
  return (await gitOk(['--git-dir', path, 'rev-parse', '--git-dir'])) ? path : null
}

/** Total bytes under `path`; never follows symlinks; unreadable entries count as 0. */
export function dirSize(path: string): number {
  let total = 0
  const stack = [path]
  while (stack.length) {
    const p = stack.pop()!
    let st
    try {
      st = lstatSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      let names: string[] = []
      try {
        names = readdirSync(p)
      } catch {
        /* unreadable */
      }
      for (const n of names) stack.push(join(p, n))
    } else {
      total += st.size
    }
  }
  return total
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

interface TaskRow {
  id: string
  title: string
  state: TaskState
  project: string
  parent_id: string | null
  updated_at: string
}

function taskRows(store: Store, ids: string[]): Map<string, TaskRow> {
  const out = new Map<string, TaskRow>()
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500)
    const rows = store.db
      .prepare(`SELECT id, title, state, project, parent_id, updated_at FROM tasks WHERE id IN (${batch.map(() => '?').join(',')})`)
      .all(...batch) as TaskRow[]
    for (const r of rows) out.set(r.id, r)
  }
  return out
}

// -- workspaces --------------------------------------------------------------------

interface WorkspaceEntry {
  name: string
  path: string
  taskId: string
  kind: 'execute' | 'verify' | 'integrate'
}

const SUFFIX_KINDS: [string, 'verify' | 'integrate'][] = [
  ['.verify', 'verify'],
  ['.integrate', 'integrate'],
]

/** Candidate workspace directories: plain directories only, never `_*` or `.*`. */
function listWorkspaceDirs(workspacesDir: string): WorkspaceEntry[] {
  let entries
  try {
    entries = readdirSync(workspacesDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: WorkspaceEntry[] = []
  for (const e of entries) {
    if (e.name.startsWith('_') || e.name.startsWith('.')) continue
    if (!e.isDirectory()) continue // symlinks and files are never touched
    const suffix = SUFFIX_KINDS.find(([sfx]) => e.name.endsWith(sfx))
    out.push({
      name: e.name,
      path: join(workspacesDir, e.name),
      taskId: suffix ? e.name.slice(0, -suffix[0].length) : e.name,
      kind: suffix ? suffix[1] : 'execute',
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function hubPath(workspacesDir: string, projectId: string): string {
  return join(workspacesDir, '_hub', `${projectId}.git`)
}

/** Where a project's commits are safe: its repository and its MAOP hub (when they exist). */
async function safeStores(ctx: CleanupContext, project: Project | undefined, extraRepo: string | undefined, cache: Map<string, string[]>): Promise<string[]> {
  const key = `${project?.id ?? ''}\0${extraRepo ?? ''}`
  const hit = cache.get(key)
  if (hit) return hit
  const dirs: string[] = []
  if (project?.path) {
    const d = await repoGitDir(project.path)
    if (d) dirs.push(d)
  }
  if (project) {
    const hub = await bareGitDir(hubPath(ctx.workspacesDir, project.id))
    if (hub) dirs.push(hub)
  }
  // a task scoped to a local repository path (legacy projects without a registered path)
  if (extraRepo && isAbsolute(extraRepo) && existsSync(extraRepo)) {
    const d = (await repoGitDir(extraRepo)) ?? (await bareGitDir(extraRepo))
    if (d && !dirs.includes(d)) dirs.push(d)
  }
  cache.set(key, dirs)
  return dirs
}

export type Tip = { sha: string; ref: string }
type CommitCheck =
  | { kind: 'safe'; rescue: Tip[] }
  | { kind: 'unique'; commits: Tip[] }
  | { kind: 'dirty'; count: number }
  | { kind: 'error'; reason: string }

/**
 * The subset of `shas` reachable from a ref (or HEAD) of `store` — not merely
 * present as objects there. Two git calls per store, whatever the count.
 */
export async function reachableIn(store: string, shas: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  if (!shas.length) return out
  let present: string[]
  try {
    const res = await gitInput(['--git-dir', store, 'cat-file', '--batch-check=%(objectname) %(objecttype)'], shas.join('\n') + '\n')
    present = res
      .split('\n')
      .map((l) => l.trim().split(' '))
      .filter(([sha, type]) => sha && type === 'commit')
      .map(([sha]) => sha!)
  } catch {
    return out
  }
  if (!present.length) return out
  let unreachable: Set<string>
  try {
    // commits reachable from the given tips but from no ref of the store; a
    // tip reachable from a ref is never in this list
    const res = await gitInput(['--git-dir', store, 'rev-list', '--not', '--all', '--stdin'], present.join('\n') + '\n')
    unreachable = new Set(res.split('\n').map((l) => l.trim()).filter(Boolean))
  } catch {
    return out
  }
  for (const sha of present) if (!unreachable.has(sha)) out.add(sha)
  return out
}

/** Uncommitted changes outside .maop/, or null when status cannot be read. */
async function uncommittedCount(gitDir: string, path: string): Promise<number | null> {
  try {
    const out = await git(['--git-dir', gitDir, '--work-tree', path, 'status', '--porcelain', '--untracked-files=all'])
    return out
      .split('\n')
      .filter(Boolean)
      .filter((l) => {
        const file = l.slice(3).replace(/^"/, '')
        return !(file === '.maop' || file.startsWith('.maop/'))
      }).length
  } catch {
    return null
  }
}

/**
 * Every commit a repository holds that could be someone's work: each ref tip
 * (branches, tags, stash, notes, other remotes — not refs/remotes/origin/*,
 * which only mirrors the source it was cloned from), HEAD, recent reflog
 * entries, and the given delivery commits it has. Too many to check: error.
 */
export async function repoTips(gitDir: string, deliveryCommits: string[] = []): Promise<{ tips: Tip[] } | { error: string }> {
  const tips: Tip[] = []
  const add = (sha: string, ref: string) => {
    if (sha && !tips.some((t) => t.sha === sha)) tips.push({ sha, ref })
  }
  let refCount = 0
  try {
    // every ref (branches, tags, stash, notes, other remotes) — not
    // refs/remotes/origin/*, which only mirrors the source it was cloned from
    const out = await git(['--git-dir', gitDir, 'for-each-ref', '--format=%(objectname) %(refname) %(*objectname)'])
    for (const line of out.split('\n')) {
      const [sha, ref, peeled] = line.trim().split(' ')
      if (!sha || !ref || ref.startsWith('refs/remotes/origin/')) continue
      refCount++
      add(peeled || sha, ref) // an annotated tag counts by its commit
    }
  } catch {
    // a repository whose refs cannot be read might still hold objects: keep it
    return { error: 'its refs could not be read' }
  }
  if (refCount > MAX_TIPS) return { error: `it has ${refCount} refs, more than the ${MAX_TIPS} cleanup checks` }
  try {
    const head = (await git(['--git-dir', gitDir, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'])).trim()
    if (head) add(head, 'HEAD')
  } catch {
    /* unborn HEAD: nothing committed there */
  }
  try {
    // recent reflog entries: a reset-away commit, older stash entries
    const out = await git(['--git-dir', gitDir, 'log', '--walk-reflogs', '--all', '--format=%H %gD', '-n', String(MAX_REFLOG + 1)])
    const lines = out.split('\n').filter(Boolean)
    if (lines.length > MAX_REFLOG) return { error: `its reflog has more than the ${MAX_REFLOG} entries cleanup checks` }
    for (const line of lines) {
      const [sha, sel] = line.trim().split(' ')
      if (sha && !sel?.startsWith('refs/remotes/origin/')) add(sha, sel ? `reflog ${sel}` : 'reflog')
    }
  } catch {
    /* no reflogs */
  }
  for (const sha of deliveryCommits) {
    if (tips.some((t) => t.sha.startsWith(sha) || sha.startsWith(t.sha))) continue
    try {
      const full = (await git(['--git-dir', gitDir, 'rev-parse', '--verify', '-q', `${sha}^{commit}`])).trim()
      if (full) add(full, 'delivery')
    } catch {
      /* not in this workspace */
    }
  }
  return { tips }
}

/**
 * Does this workspace hold a commit not reachable anywhere safe? A directory
 * that is not a readable repository (plain dir, half-clone, broken .git)
 * holds no readable commits. Git is always run with an explicit --git-dir,
 * so an enclosing repository is never consulted. When `hub` is given, tips
 * not yet safe come back as `rescue` (apply pushes them into the hub first)
 * instead of keeping the workspace.
 */
async function checkWorkspaceCommits(
  path: string,
  deliveryCommits: string[],
  stores: string[],
  opts: { hub: string | null; checkDirty: boolean }
): Promise<CommitCheck> {
  const gitDir = join(path, '.git')
  if (!existsSync(gitDir)) return { kind: 'safe', rescue: [] }
  if (!(await gitOk(['--git-dir', gitDir, 'rev-parse', '--git-dir']))) return { kind: 'safe', rescue: [] } // broken: nothing readable
  if (opts.checkDirty) {
    const n = await uncommittedCount(gitDir, path)
    if (n === null) return { kind: 'error', reason: 'its uncommitted changes could not be read' }
    if (n > 0) return { kind: 'dirty', count: n }
  }
  const collected = await repoTips(gitDir, deliveryCommits)
  if ('error' in collected) return { kind: 'error', reason: collected.error }
  const tips = collected.tips
  let pending = tips
  for (const s of stores) {
    if (!pending.length) break
    const safe = await reachableIn(s, pending.map((t) => t.sha))
    pending = pending.filter((t) => !safe.has(t.sha))
  }
  if (!pending.length) return { kind: 'safe', rescue: [] }
  if (opts.hub) return { kind: 'safe', rescue: pending }
  return { kind: 'unique', commits: pending }
}

/**
 * Save `shas` of the repository at `gitDir` into the hub under
 * refs/maop/rescue/<dirName>/<n> (fresh numbers; nothing there is ever
 * overwritten), so they are reachable there. Returns the refs written.
 */
export async function rescueIntoHub(gitDir: string, hub: string, dirName: string, shas: string[]): Promise<string[]> {
  if (!shas.length) return []
  const prefix = `refs/maop/rescue/${dirName.replace(/[^\w.-]/g, '_').replace(/^\.+/, '_')}`
  let next = 0
  try {
    const out = await git(['--git-dir', hub, 'for-each-ref', '--format=%(refname)', prefix])
    for (const r of out.split('\n').filter(Boolean)) {
      const n = Number(r.slice(prefix.length + 1))
      if (Number.isInteger(n) && n >= next) next = n + 1
    }
  } catch {
    /* none yet */
  }
  const refs = shas.map((_, i) => `${prefix}/${next + i}`)
  await git(['--git-dir', gitDir, 'push', '--quiet', '--no-verify', hub, ...shas.map((sha, i) => `${sha}:${refs[i]}`)])
  return refs
}

/** Attribute a workspace whose task record is gone, by its origin remote. */
async function attributeOrphan(ctx: CleanupContext, path: string, projects: Project[]): Promise<string | null> {
  const gitDir = join(path, '.git')
  if (!existsSync(gitDir)) return null
  let url: string
  try {
    url = (await git(['--git-dir', gitDir, 'config', '--get', 'remote.origin.url'])).trim()
  } catch {
    return null
  }
  if (!url) return null
  const target = realOrSelf(url.replace(/^file:\/\//, ''))
  for (const p of projects) {
    if (p.path && realOrSelf(p.path) === target) return p.id
    if (realOrSelf(hubPath(ctx.workspacesDir, p.id)) === target) return p.id
  }
  return null
}

function isEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).filter((f) => f !== '.DS_Store').length === 0
  } catch {
    return false
  }
}

function projectCheckoutAt(path: string, projects: Project[]): Project | undefined {
  const real = realOrSelf(path)
  return projects.find((p) => {
    if (!p.path) return false
    const pp = realOrSelf(p.path)
    return isInside(pp, real) || isInside(real, pp)
  })
}

/** Commits recorded by every delivery of a task (retained or about to go). */
function deliveryCommits(ctx: CleanupContext, taskId: string): string[] {
  const out = new Set<string>()
  for (const d of ctx.store.listDeliveries(taskId)) {
    const c = d.artifact.commit?.trim()
    if (c && /^[0-9a-f]{7,40}$/i.test(c)) out.add(c.toLowerCase())
  }
  return [...out]
}

const HARD_PROTECTIONS = ['pending decision', 'active claim', 'unresolved external action']

interface WorkspaceScan {
  items: CleanupWorkspace[]
}

async function scanWorkspaces(
  ctx: CleanupContext,
  opts: { project?: string; cutoff: string; states: TaskState[]; now: number; check: boolean; hardSkips: Map<string, string> }
): Promise<WorkspaceScan> {
  const projects = ctx.store.projects.list({ includeArchived: true })
  const byId = new Map(projects.map((p) => [p.id, p]))
  const storeCache = new Map<string, string[]>()
  const items: CleanupWorkspace[] = []
  for (const e of listWorkspaceDirs(ctx.workspacesDir)) {
    const task = ctx.store.getTask(e.taskId)
    let mtime: string
    try {
      mtime = statSync(e.path).mtime.toISOString()
    } catch {
      continue
    }
    const project = task ? task.project : await attributeOrphan(ctx, e.path, projects)
    const plainDir = !existsSync(join(e.path, '.git'))
    if (opts.project !== undefined && project !== opts.project) continue
    const agedFrom = task ? task.updatedAt : mtime
    const item: CleanupWorkspace = {
      name: e.name,
      path: e.path,
      taskId: task ? task.id : null,
      kind: e.kind,
      project,
      bytes: dirSize(e.path),
      agedFrom,
      bucket: bucketOf(agedFrom, opts.now),
      reclaimable: false,
      reason: null,
    }
    items.push(item)
    if (!opts.check) continue
    const checkout = projectCheckoutAt(e.path, projects)
    if (checkout) {
      item.reason = `the checkout of project ${checkout.id}`
    } else if (task && !TERMINAL_STATES.includes(task.state)) {
      item.reason = `active work: its task is ${task.state}`
    } else if (task && !opts.states.includes(task.state)) {
      item.reason = `its task is ${task.state}, not one of ${opts.states.join(', ')}`
    } else if (agedFrom >= opts.cutoff) {
      item.reason = task ? 'its task finished after the cutoff' : 'changed after the cutoff'
    } else if (task && opts.hardSkips.has(task.id)) {
      item.reason = `its task record is protected: ${opts.hardSkips.get(task.id)}`
    } else if (!task && plainDir && !isEmptyDir(e.path)) {
      // no task record and no repository: possibly the owner's own folder
      item.reason = 'not a MAOP workspace (no task record and no repository); remove it yourself if it is not needed'
    } else {
      const proj = project ? byId.get(project) : undefined
      const stores = await safeStores(ctx, proj, task?.scope.repo, storeCache)
      const hub = proj ? await bareGitDir(hubPath(ctx.workspacesDir, proj.id)) : null
      const res = await checkWorkspaceCommits(e.path, task ? deliveryCommits(ctx, task.id) : [], stores, { hub, checkDirty: e.kind !== 'verify' })
      if (res.kind === 'unique') {
        const first = res.commits[0]!
        item.uniqueCommits = res.commits
        item.reason =
          `holds commits not saved elsewhere: the only copy of commit ${first.sha.slice(0, 10)} (${first.ref.replace(/^refs\/heads\//, '')})` +
          (res.commits.length > 1 ? ` and ${res.commits.length - 1} more` : '') +
          ` — not reachable in the project repository or its MAOP hub`
      } else if (res.kind === 'dirty') {
        item.reason = `has ${res.count} uncommitted change(s) — commit or discard them first`
      } else if (res.kind === 'error') {
        item.reason = `kept: ${res.reason}`
      } else {
        item.reclaimable = true
        if (res.rescue.length) item.rescue = res.rescue
      }
    }
  }
  return { items }
}

// -- storage -----------------------------------------------------------------------

export async function storageSizes(ctx: CleanupContext, scanned?: CleanupWorkspace[]): Promise<StorageSizes> {
  const bytes = fileBytes(ctx.dbPath)
  const walBytes = fileBytes(`${ctx.dbPath}-wal`)
  const items =
    scanned ??
    (await scanWorkspaces(ctx, { cutoff: '', states: [], now: Date.now(), check: false, hardSkips: new Map() })).items
  const byProject = new Map<string | null, { count: number; bytes: number }>()
  let total = 0
  for (const w of items) {
    const cur = byProject.get(w.project) ?? { count: 0, bytes: 0 }
    cur.count += 1
    cur.bytes += w.bytes
    byProject.set(w.project, cur)
    total += w.bytes
  }
  const hubDir = join(ctx.workspacesDir, '_hub')
  const hubBytes = existsSync(hubDir) ? dirSize(hubDir) : 0
  return {
    database: { path: ctx.dbPath, bytes, walBytes, totalBytes: bytes + walBytes },
    workspaces: {
      dir: ctx.workspacesDir,
      totalBytes: total,
      hubBytes,
      byProject: [...byProject.entries()]
        .map(([project, v]) => ({ project, ...v }))
        .sort((a, b) => b.bytes - a.bytes),
    },
  }
}

// -- preview -------------------------------------------------------------------------

interface Resolved {
  project?: string
  cutoff: string
  states: TaskState[]
  records: boolean
  workers: boolean
  workspaces: boolean
  includePublished: boolean
  sizes: boolean
  workerCutoff: string | null
  now: number
}

function resolveInput(ctx: CleanupContext, input: CleanupInput): Resolved {
  const now = input.now ?? Date.now()
  if (input.project !== undefined && !ctx.store.projects.get(input.project)) {
    throw new CleanupInputError(`unknown project "${input.project}"`)
  }
  let cutoff: string
  if (input.before !== undefined) {
    const t = Date.parse(input.before)
    if (Number.isNaN(t)) throw new CleanupInputError(`before must be a date, got '${input.before}'`)
    cutoff = new Date(t).toISOString()
  } else {
    const ms = input.olderThanMs ?? DEFAULT_CLEANUP_AGE_MS
    if (!Number.isFinite(ms) || ms < 0) throw new CleanupInputError('olderThan must be a non-negative age')
    cutoff = cutoffFrom(now, ms)
  }
  const states = input.states && input.states.length ? [...input.states] : [...PURGE_DEFAULT_STATES]
  try {
    validatePurgeStates(states)
  } catch (err) {
    throw new CleanupInputError((err as Error).message.replace(/^purge: /, ''))
  }
  const workers = input.workers ?? false
  let workerCutoff: string | null = null
  if (workers) {
    workerCutoff = input.staleWorkerAgeMs !== undefined ? cutoffFrom(now, input.staleWorkerAgeMs) : cutoff
  }
  return {
    project: input.project,
    cutoff,
    states,
    records: input.records ?? true,
    workers,
    workspaces: input.workspaces ?? false,
    includePublished: input.includePublished ?? false,
    sizes: input.sizes ?? true,
    workerCutoff,
    now,
  }
}

function staleWorkers(ctx: CleanupContext, r: Resolved): CleanupWorker[] {
  if (!r.workers || !r.workerCutoff) return []
  const busy = new Set(
    (ctx.store.db.prepare(`SELECT DISTINCT agent_id FROM claims WHERE status = 'active'`).all() as { agent_id: string }[]).map((x) => x.agent_id)
  )
  const out: CleanupWorker[] = []
  for (const w of ctx.store.listWorkers()) {
    if (w.status !== 'offline' || w.heartbeatAt >= r.workerCutoff) continue
    const projects = Array.isArray(w.meta.projects) ? (w.meta.projects as unknown[]).filter((p): p is string => typeof p === 'string') : []
    if (r.project !== undefined && !projects.includes(r.project)) continue
    const removable = !busy.has(w.id)
    out.push({ id: w.id, name: w.name, heartbeatAt: w.heartbeatAt, projects, removable, reason: removable ? null : 'holds an active claim' })
  }
  return out
}

export async function cleanupPreview(ctx: CleanupContext, input: CleanupInput = {}): Promise<CleanupPreview> {
  const r = resolveInput(ctx, input)
  const store = ctx.store
  const dry: PurgeResult | null = r.records
    ? store.purge({ before: r.cutoff, states: r.states, project: r.project, includePublished: r.includePublished, dryRun: true })
    : null
  const rows = taskRows(store, [...(dry?.taskIds ?? []), ...(dry?.skipped.map((s) => s.id) ?? [])])
  const hardSkips = new Map<string, string>()
  for (const s of dry?.skipped ?? []) if (HARD_PROTECTIONS.includes(s.reason)) hardSkips.set(s.id, s.reason)
  // Workspace protection must not depend on records being part of this
  // cleanup: compute the hard protections even when records are excluded.
  if (!r.records && r.workspaces) {
    const d = store.purge({ before: r.cutoff, states: r.states, project: r.project, dryRun: true })
    for (const s of d.skipped) if (HARD_PROTECTIONS.includes(s.reason)) hardSkips.set(s.id, s.reason)
  }

  const scan = r.workspaces || r.sizes
    ? await scanWorkspaces(ctx, { project: r.project, cutoff: r.cutoff, states: r.states, now: r.now, check: r.workspaces, hardSkips })
    : { items: [] }
  const workspaces = r.workspaces ? scan.items : []

  const groups = new Map<string | null, CleanupGroup>()
  const group = (project: string | null): CleanupGroup => {
    let g = groups.get(project)
    if (!g) {
      const p = project ? store.projects.get(project) : undefined
      g = {
        project,
        name: p?.name ?? project ?? 'Unattributed workspaces',
        status: p ? p.status : 'unregistered',
        activeTasks: project ? store.projects.activeTaskCount(project) : 0,
        buckets: AGE_BUCKETS.map((label) => ({ label, tasks: 0, workspaces: 0, workspaceBytes: 0 })),
        tasks: [],
        skipped: [],
        workspaces: [],
        reclaimableBytes: 0,
        publishedForgotten: [],
      }
      groups.set(project, g)
    }
    return g
  }
  const item = (id: string): CleanupTaskItem | null => {
    const t = rows.get(id)
    if (!t) return null
    return { id: t.id, title: t.title, state: t.state, project: t.project, parentId: t.parent_id, updatedAt: t.updated_at, bucket: bucketOf(t.updated_at, r.now) }
  }
  const published = r.includePublished ? publishedResults(store.db) : new Map<string, { branch: string | null }>()
  for (const id of dry?.taskIds ?? []) {
    const it = item(id)
    if (!it) continue
    const g = group(it.project)
    g.tasks.push(it)
    g.buckets.find((b) => b.label === it.bucket)!.tasks += 1
    const pub = published.get(id)
    if (pub) g.publishedForgotten.push({ id, title: it.title, branch: pub.branch })
  }
  for (const s of dry?.skipped ?? []) {
    const it = item(s.id)
    if (it) group(it.project).skipped.push({ ...it, reason: s.reason })
  }
  for (const w of workspaces) {
    const g = group(w.project)
    g.workspaces.push(w)
    if (w.reclaimable) {
      g.reclaimableBytes += w.bytes
      const b = g.buckets.find((x) => x.label === w.bucket)!
      b.workspaces += 1
      b.workspaceBytes += w.bytes
    }
  }
  if (r.project !== undefined) group(r.project)

  const workers = staleWorkers(ctx, r)
  const counts = dry?.counts ?? {}
  const reclaimable = workspaces.filter((w) => w.reclaimable)
  return {
    generatedAt: new Date(r.now).toISOString(),
    cutoff: r.cutoff,
    states: r.states,
    project: r.project ?? null,
    include: { records: r.records, workers: r.workers, workspaces: r.workspaces, published: r.includePublished },
    workerCutoff: r.workerCutoff,
    groups: [...groups.values()].sort((a, b) => (a.project === null ? 1 : b.project === null ? -1 : a.project.localeCompare(b.project))),
    counts,
    workers,
    storage: r.sizes ? await storageSizes(ctx, r.project === undefined ? scan.items : undefined) : null,
    totals: {
      tasks: dry?.taskIds.length ?? 0,
      skipped: dry?.skipped.length ?? 0,
      rows: Object.values(counts).reduce((a, b) => a + b, 0),
      workers: workers.filter((w) => w.removable).length,
      workspaces: reclaimable.length,
      workspaceBytes: reclaimable.reduce((a, w) => a + w.bytes, 0),
      keptWorkspaces: workspaces.length - reclaimable.length,
    },
  }
}

// -- apply ---------------------------------------------------------------------------

/**
 * Recompute the preview for the same input and delete what it allows: task
 * records (Store.purge re-checks eligibility in its own transaction and
 * advances the purgedBefore watermark), stale worker rows (re-checked in the
 * DELETE), and reclaimable workspaces (each re-checked just before removal).
 * Records one global `cleanup` event.
 */
export async function cleanupApply(
  ctx: CleanupContext,
  input: CleanupInput = {},
  actor = 'system',
  trigger: 'manual' | 'retention' = 'manual'
): Promise<CleanupApplyResult> {
  const preview = await cleanupPreview(ctx, { ...input, sizes: input.sizes ?? false })
  const store = ctx.store

  // workspaces first: their task records (attribution, state) are still there
  const removedWorkspaces: { path: string; bytes: number }[] = []
  const keptAtApply: { path: string; reason: string }[] = []
  const rescued: { path: string; refs: string[] }[] = []
  for (const g of preview.groups) {
    for (const w of g.workspaces) {
      if (!w.reclaimable) continue
      const task = w.taskId ? store.getTask(w.taskId) : undefined
      if (task && !TERMINAL_STATES.includes(task.state)) {
        keptAtApply.push({ path: w.path, reason: `its task is ${task.state} again` })
        continue
      }
      if (!existsSync(w.path)) continue
      try {
        const st = lstatSync(w.path)
        if (!st.isDirectory()) {
          keptAtApply.push({ path: w.path, reason: 'no longer a plain directory' })
          continue
        }
        if (w.rescue?.length) {
          // save the commits only this workspace holds into the hub first, then
          // confirm they are reachable there before anything is removed
          const hub = w.project ? await bareGitDir(hubPath(ctx.workspacesDir, w.project)) : null
          if (!hub) {
            keptAtApply.push({ path: w.path, reason: 'holds commits not saved elsewhere, and the project hub is gone' })
            continue
          }
          const shas = w.rescue.map((t) => t.sha)
          const refs = await rescueIntoHub(join(w.path, '.git'), hub, w.name, shas)
          const safe = await reachableIn(hub, shas)
          if (shas.some((sha) => !safe.has(sha))) {
            keptAtApply.push({ path: w.path, reason: 'its commits could not be saved into the project hub' })
            continue
          }
          rescued.push({ path: w.path, refs })
        }
        rmSync(w.path, { recursive: true, force: true })
        removedWorkspaces.push({ path: w.path, bytes: w.bytes })
      } catch (err) {
        keptAtApply.push({ path: w.path, reason: err instanceof Error ? err.message : String(err) })
      }
    }
  }

  const purge = preview.include.records
    ? store.purge({ before: preview.cutoff, states: preview.states, project: preview.project ?? undefined, includePublished: preview.include.published }, actor)
    : null

  const removedWorkers: string[] = []
  if (preview.include.workers && preview.workerCutoff) {
    const del = store.db.prepare(
      `DELETE FROM workers WHERE id = ? AND status = 'offline' AND heartbeat_at < ?
         AND NOT EXISTS (SELECT 1 FROM claims WHERE claims.agent_id = workers.id AND claims.status = 'active')`
    )
    store.db.transaction(() => {
      for (const w of preview.workers) {
        if (w.removable && del.run(w.id, preview.workerCutoff).changes > 0) removedWorkers.push(w.id)
      }
    }).immediate()
  }

  const freedBytes = removedWorkspaces.reduce((a, w) => a + w.bytes, 0)
  store.db
    .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
    .run(
      newId('ev'),
      null,
      EVENT.CLEANUP,
      actor,
      JSON.stringify({
        trigger,
        project: preview.project,
        cutoff: preview.cutoff,
        states: preview.states,
        tasks: purge?.taskIds.length ?? 0,
        workers: removedWorkers,
        workspaces: removedWorkspaces.map((w) => w.path),
        ...(rescued.length ? { rescued } : {}),
        freedBytes,
      }),
      nowIso()
    )

  let vacuumed = false
  if (input.vacuum) {
    store.db.exec('VACUUM')
    vacuumed = true
  }
  return { preview, purge, removedWorkers, removedWorkspaces, keptAtApply, rescued, freedBytes, vacuumed }
}

// -- retention -----------------------------------------------------------------------

export interface RetentionView {
  /** Global default in days; null = retention never auto-applies by default. */
  globalDays: number | null
  /** Retention also forgets published results (default false: they are kept). */
  includePublished: boolean
  projects: {
    id: string
    name: string
    status: 'active' | 'archived'
    /** The per-project override (wins over the global default). */
    retentionDays: number | null
    /** What applies: the override, else the global default, else null (off). */
    effectiveDays: number | null
    /** The purge watermark: records last updated before it may have been deleted. */
    purgedBefore: string | null
  }[]
}

function parseDays(v: string | null): number | null {
  if (v == null) return null
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 ? n : null
}

export function retentionView(store: Store): RetentionView {
  const globalDays = parseDays(store.projects.getSetting(SETTING.RETENTION_DAYS))
  return {
    globalDays,
    includePublished: store.projects.getSetting(SETTING.RETENTION_INCLUDE_PUBLISHED) === 'true',
    projects: store.projects.list({ includeArchived: true }).map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      retentionDays: p.retentionDays,
      effectiveDays: p.retentionDays ?? globalDays,
      purgedBefore: store.projects.getSetting(purgedBeforeKey(p.id)),
    })),
  }
}

/**
 * Set (or with null, clear) the global default, or one project's override;
 * and/or the global includePublished flag. `days` left out changes no days.
 */
export function setRetention(store: Store, input: { days?: number | null; project?: string; includePublished?: boolean }, actor: string): RetentionView {
  if (input.includePublished !== undefined) {
    if (input.project !== undefined) throw new CleanupInputError('includePublished is a global retention setting, not per project')
    store.projects.setSetting(SETTING.RETENTION_INCLUDE_PUBLISHED, input.includePublished ? 'true' : null, actor)
  }
  if (input.days === undefined) {
    if (input.includePublished === undefined) throw new CleanupInputError('days (or includePublished) is required')
    return retentionView(store)
  }
  if (input.days !== null && (!Number.isInteger(input.days) || input.days < 1)) {
    throw new CleanupInputError('days must be a positive whole number of days, or null (off)')
  }
  if (input.project !== undefined) {
    if (!store.projects.get(input.project)) throw new CleanupInputError(`unknown project "${input.project}"`)
    store.projects.update(input.project, { retentionDays: input.days }, actor)
  } else {
    store.projects.setSetting(SETTING.RETENTION_DAYS, input.days === null ? null : String(input.days), actor)
  }
  return retentionView(store)
}

export interface RetentionRun {
  project: string
  days: number
  cutoff: string
  tasks: number
  workspaces: number
  freedBytes: number
}

/**
 * Apply retention once: for every project (archived included — they follow
 * their own setting) whose effective retention is set, clean records and
 * reclaimable workspaces older than that many days. Projects with no
 * effective setting are left alone.
 */
export async function applyRetention(ctx: CleanupContext, actor = 'orchestrator', now = Date.now()): Promise<RetentionRun[]> {
  const runs: RetentionRun[] = []
  const view = retentionView(ctx.store)
  for (const p of view.projects) {
    if (p.effectiveDays === null) continue
    const res = await cleanupApply(
      ctx,
      { project: p.id, olderThanMs: p.effectiveDays * DAY_MS, records: true, workspaces: true, includePublished: view.includePublished, sizes: false, now },
      actor,
      'retention'
    )
    runs.push({
      project: p.id,
      days: p.effectiveDays,
      cutoff: res.preview.cutoff,
      tasks: res.purge?.taskIds.length ?? 0,
      workspaces: res.removedWorkspaces.length,
      freedBytes: res.freedBytes,
    })
  }
  return runs
}

/** For callers printing sizes. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}
