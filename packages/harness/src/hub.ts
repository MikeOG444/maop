/**
 * Project code delivery, Git side (milestone "real project work", phase 2).
 *
 * Every registered project with a repository gets a MAOP-owned bare mirror,
 * the *hub*, at `<workspacesDir>/_hub/<projectId>.git`. MAOP never writes to
 * the owner's repository while work runs: task workspaces clone the hub,
 * delivered commits are saved to the hub before the delivery is recorded,
 * verification, prerequisite hand-down and integration read from the hub.
 * The owner's repository is written in exactly three ways, each on its own
 * path: publication of a verified result as a new local branch `maop/...`
 * (adds a ref, never touches the working tree or the current branch), and the
 * owner's explicit merge and push actions.
 *
 * Hub layout:
 *   refs/remotes/project/*        the project's branches, refreshed on use
 *   refs/heads/task/<taskId>      each task's delivered branch
 *   refs/heads/maop/integrate/<parentId>  each parent's integration branch
 *   refs/maop/commits/<sha>       every delivered or integrated commit, kept
 *                                 reachable whatever happens to branches
 *   refs/maop/base/<rootId>       each tree's pinned base
 *   refs/maop/rescue/<dir>/<n>    commits saved from a workspace MAOP was
 *                                 about to rebuild or re-point (never lost)
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  PREREQUISITE_CONFLICT,
  reachableIn,
  repoTips,
  rescueIntoHub,
  slugify,
  type BaseRef,
  type IntegrationPlan,
  type MaopConfig,
  type Project,
  type Store,
  type Task,
  type VerifiedCommit,
} from '@maop/core'

const execFileP = promisify(execFile)
const GIT_TIMEOUT_MS = 120_000
/** Identity of the commits MAOP itself makes (prerequisite and integration merges, merge commits). */
const MAOP_IDENT = ['-c', 'user.name=MAOP', '-c', 'user.email=maop@localhost']

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly code: number | null
  ) {
    super(message)
    this.name = 'GitError'
  }
}

export async function git(args: string[], cwd?: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  try {
    const { stdout } = await execFileP('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
    })
    return stdout
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string; code?: number }
    const stderr = (e.stderr ?? '').trim()
    const ex = new GitError(`git ${args.join(' ')} failed${cwd ? ` in ${cwd}` : ''}: ${stderr || e.message}`, stderr, typeof e.code === 'number' ? e.code : null)
    ;(ex as GitError & { stdout?: string }).stdout = e.stdout
    throw ex
  }
}

async function ok(args: string[], cwd?: string): Promise<boolean> {
  try {
    await git(args, cwd)
    return true
  } catch {
    return false
  }
}

async function revParse(ref: string, cwd: string): Promise<string | null> {
  try {
    return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)).trim() || null
  } catch {
    return null
  }
}

const hasCommit = (sha: string, cwd: string) => ok(['cat-file', '-e', `${sha}^{commit}`], cwd)
const isAncestor = (a: string, b: string, cwd: string) => ok(['merge-base', '--is-ancestor', a, b], cwd)

async function isWorkingTreeRoot(dir: string): Promise<boolean> {
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], dir)).trim()
    return realpathSync.native(top) === realpathSync.native(dir)
  } catch {
    return false
  }
}

function realOr(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

/** True when the clone at `dir` has `hub` as its origin (paths compared by realpath; file:// and relative URLs resolved). */
async function originIsHub(dir: string, hub: string): Promise<boolean> {
  let url: string
  try {
    url = (await git(['remote', 'get-url', 'origin'], dir)).trim()
  } catch {
    return false
  }
  if (!url) return false
  const local = url.replace(/^file:\/\//, '')
  if (/^[\w.+-]+:\/\//.test(local) || /^[\w.-]+@[\w.-]+:/.test(local)) return false // a network remote is never the hub
  return realOr(isAbsolute(local) ? local : resolve(dir, local)) === realOr(hub)
}

/**
 * Save every commit of the repository at `dir` that the hub cannot reach —
 * branch tips, tags, stash, HEAD, recent reflog, and (when `withDirty`) a
 * snapshot of uncommitted tracked changes — into the hub under
 * refs/maop/rescue/<name>/<n>. Returns the refs written (empty: nothing was
 * at risk). Throws when it cannot make them safe, so the caller keeps `dir`.
 */
export async function rescueToHub(dir: string, hub: string, name: string, opts: { withDirty?: boolean } = {}): Promise<string[]> {
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'], dir)).trim()
  const collected = await repoTips(gitDir)
  if ('error' in collected) throw new Error(`cannot check ${dir} for unsaved commits: ${collected.error}`)
  const shas = collected.tips.map((t) => t.sha)
  if (opts.withDirty) {
    // a commit object capturing uncommitted tracked changes; touches nothing
    const snap = await git(['stash', 'create', 'maop: uncommitted changes before rebuild'], dir).then((o) => o.trim()).catch(() => '')
    if (snap && !shas.includes(snap)) shas.push(snap)
  }
  const safe = await reachableIn(hub, shas)
  const unsaved = shas.filter((s) => !safe.has(s))
  if (!unsaved.length) return []
  const refs = await rescueIntoHub(gitDir, hub, name, unsaved)
  const now = await reachableIn(hub, unsaved)
  if (unsaved.some((s) => !now.has(s))) throw new Error(`could not save the commits of ${dir} into the project hub`)
  return refs
}

/** Retry a git call that can race another process on the same repository (ref locks). */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (err) {
      if (i >= attempts) throw err
      await new Promise((r) => setTimeout(r, 150 * i))
    }
  }
}

// ---------------------------------------------------------------------------
// The hub
// ---------------------------------------------------------------------------

export function hubPath(config: Pick<MaopConfig, 'workspacesDir'>, projectId: string): string {
  return join(config.workspacesDir, '_hub', `${projectId}.git`)
}

/**
 * Create the project's hub on first use and refresh its copy of the project's
 * branches. Reads the project repository only. Idempotent and safe to call
 * from several workers at once.
 */
export async function ensureHub(config: Pick<MaopConfig, 'workspacesDir'>, project: Project): Promise<string> {
  if (!project.path) throw new Error(`project ${project.id} has no repository`)
  const hub = hubPath(config, project.id)
  if (!existsSync(join(hub, 'HEAD'))) {
    mkdirSync(hub, { recursive: true })
    await git(['init', '--bare', '--quiet', hub])
  }
  // fetch-by-SHA from task workspaces and verification checkouts
  await git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], hub)
  await withRetry(() => git(['fetch', '--quiet', '--no-tags', project.path!, '+refs/heads/*:refs/remotes/project/*'], hub))
  return hub
}

/** The project repository's committed HEAD: the base when the release pinned none. */
export async function repoHead(repo: string): Promise<BaseRef> {
  const commit = await revParse('HEAD', repo)
  if (!commit) throw new Error(`${repo} has no commits yet; make a first commit so task branches have a base`)
  let branch: string | null = null
  try {
    branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo)).trim() || null
  } catch {
    branch = null
  }
  return { branch, commit }
}

/**
 * The tree's base, resolved and pinned: the root's pinned base, else the
 * project's HEAD now (recorded on the root so every task of the tree uses the
 * same one). The commit is fetched into the hub and kept reachable there.
 */
export async function resolveBase(store: Store, task: Task, project: Project, hub: string, actor: string): Promise<BaseRef> {
  let base = store.git.base(task.id) ?? store.git.pinBase(task.id, await repoHead(project.path!), actor)
  if (!(await hasCommit(base.commit, hub))) {
    // a base outside every branch (e.g. pinned, then the branch was reset): try by SHA
    await ok(['fetch', '--quiet', '--no-tags', project.path!, base.commit], hub)
  }
  const full = await revParse(base.commit, hub)
  if (!full) throw new Error(`the pinned base commit ${base.commit} is not in ${project.path}; the work cannot start from it`)
  base = { ...base, commit: full }
  const root = store.rootOf(task.id)
  await ok(['update-ref', `refs/maop/base/${root.id}`, full], hub)
  return base
}

/** Save a commit into the hub under `branch` and refs/maop/commits/<sha>. */
export async function saveToHub(fromRepo: string, hub: string, commit: string, branch: string): Promise<string> {
  const sha = await revParse(commit, fromRepo)
  if (!sha) throw new Error(`commit ${commit} is not in ${fromRepo}`)
  await withRetry(() => git(['push', '--quiet', '--force', hub, `${sha}:refs/heads/${branch}`, `${sha}:refs/maop/commits/${sha}`], fromRepo))
  if (!(await hasCommit(sha, hub))) throw new Error(`commit ${sha} did not reach the project hub ${hub}`)
  return sha
}

/** Fetch commits from the hub into a clone of it (the hub allows fetch by SHA). */
async function fetchCommits(dir: string, shas: string[]): Promise<void> {
  const missing: string[] = []
  for (const s of shas) if (!(await hasCommit(s, dir))) missing.push(s)
  if (missing.length) await withRetry(() => git(['fetch', '--quiet', '--no-tags', 'origin', ...missing], dir))
}

async function ensureIdentity(dir: string): Promise<void> {
  if (!(await ok(['config', 'user.email'], dir))) await git(['config', 'user.email', 'maop@localhost'], dir)
  if (!(await ok(['config', 'user.name'], dir))) await git(['config', 'user.name', 'MAOP'], dir)
}

/** Keep MAOP's per-workspace protocol files out of every commit. */
function excludeMaopDir(dir: string): void {
  try {
    const file = join(dir, '.git', 'info', 'exclude')
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (!cur.split('\n').includes('/.maop/')) {
      mkdirSync(join(dir, '.git', 'info'), { recursive: true })
      appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}/.maop/\n`)
    }
  } catch {
    // best effort: the outcome file is deleted after each run anyway
  }
}

async function conflictedFiles(dir: string): Promise<string[]> {
  try {
    return (await git(['diff', '--name-only', '--diff-filter=U'], dir)).split('\n').map((l) => l.trim()).filter(Boolean)
  } catch {
    return []
  }
}

async function changedFiles(dir: string, from: string, to: string): Promise<Set<string>> {
  try {
    return new Set((await git(['diff', '--name-only', from, to], dir)).split('\n').map((l) => l.trim()).filter(Boolean))
  } catch {
    return new Set()
  }
}

// ---------------------------------------------------------------------------
// Task workspaces
// ---------------------------------------------------------------------------

export interface ProjectWorkspace {
  dir: string
  hub: string
  project: Project
  branch: string
  base: BaseRef
  /** Prerequisite commits merged into the workspace by this call or earlier. */
  prerequisites: VerifiedCommit[]
  /** Set when merging prerequisites conflicted: the run must not start. */
  conflict: { message: string; tasks: { taskId: string; title: string }[]; files: string[] } | null
  /** What the agent should know about its workspace, for the prompt. */
  notes: string[]
}

/**
 * Provision a project task's workspace `<workspacesDir>/<taskId>`: a clone of
 * the hub, on branch `task/<taskId>` (or scope.branch), started from the
 * tree's pinned base. With `mergePrerequisites` (an execute run), every
 * verified commit of the task's prerequisites in the project is merged in, in
 * dependency order, unless the branch already contains it. A merge conflict
 * aborts cleanly and is returned (never retried blindly): the caller blocks
 * the task naming the prerequisites and files. A valid earlier workspace is
 * reused so a retry resumes; anything else in its place is rebuilt.
 */
export async function prepareProjectWorkspace(
  store: Store,
  task: Task,
  project: Project,
  config: Pick<MaopConfig, 'workspacesDir'>,
  opts: { mergePrerequisites: boolean; actor: string }
): Promise<ProjectWorkspace> {
  const hub = await ensureHub(config, project)
  const base = await resolveBase(store, task, project, hub, opts.actor)
  const dir = join(config.workspacesDir, task.id)
  const branch = task.scope.branch ?? `task/${task.id}`

  const adoptNotes: string[] = []
  if (existsSync(dir)) {
    if (!(await isWorkingTreeRoot(dir))) {
      rmSync(dir, { recursive: true, force: true }) // not a repository: nothing committed to lose
    } else if (!(await originIsHub(dir, hub))) {
      // A valid clone of something else (a pre-hub workspace, or a moved
      // workspaces folder): never delete it. Save what the hub lacks under
      // refs/maop/rescue/<taskId>/…, then point it at the hub and carry on.
      const previous = await git(['remote', 'get-url', 'origin'], dir).then((o) => o.trim()).catch(() => '')
      const refs = await rescueToHub(dir, hub, task.id)
      if (previous) await git(['remote', 'set-url', 'origin', hub], dir)
      else await git(['remote', 'add', 'origin', hub], dir)
      await withRetry(() => git(['fetch', '--quiet', '--no-tags', 'origin'], dir))
      const msg =
        `The existing workspace ${dir} was a clone of ${previous || 'no remote'}, not the project hub; MAOP re-pointed it at the hub instead of rebuilding it` +
        (refs.length ? ` and saved ${refs.length} commit(s) it held into the hub as ${refs.join(', ')}.` : '; it held no commits the hub lacked.')
      store.appendNote(task.id, opts.actor, msg)
      adoptNotes.push(msg)
    }
  }
  if (!existsSync(dir)) {
    mkdirSync(config.workspacesDir, { recursive: true })
    await git(['clone', '--quiet', '--no-checkout', hub, dir])
  }
  await ensureIdentity(dir)
  excludeMaopDir(dir)

  const current = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir).then((s) => s.trim()).catch(() => '')
  if (current !== branch || !(await revParse('HEAD', dir))) {
    if (await revParse(`refs/heads/${branch}`, dir)) {
      await git(['checkout', '--quiet', branch], dir)
    } else {
      await ok(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], dir)
      const delivered = await revParse(`refs/remotes/origin/${branch}`, dir)
      await fetchCommits(dir, [base.commit])
      // an earlier attempt's saved branch resumes; otherwise start at the base
      await git(['checkout', '--quiet', '-B', branch, delivered ?? base.commit], dir)
    }
  }

  const notes = [
    `Your workspace is a clone of MAOP's copy of the project repository (${project.path}), on branch ${branch}, started from base ${base.branch ? `${base.branch}@` : ''}${base.commit.slice(0, 12)}. Uncommitted changes in the owner's checkout are not visible here.`,
    'Commit your work on this branch and deliver the commit SHA (artifact kind "git"). Do not push, merge or switch branches: MAOP saves your commit, verifies it, and integrates it with the rest of the PRD.',
    ...adoptNotes,
  ]
  // the outcome protocol directory, with no stale outcome from an earlier attempt
  mkdirSync(join(dir, '.maop'), { recursive: true })
  rmSync(join(dir, '.maop', 'outcome.json'), { force: true })
  const ws: ProjectWorkspace = { dir, hub, project, branch, base, prerequisites: [], conflict: null, notes }
  if (!opts.mergePrerequisites) return ws

  const prereqs = store.git.prerequisiteCommits(task)
  if (prereqs.length) await fetchCommits(dir, prereqs.map((p) => p.commit))
  const merged: VerifiedCommit[] = []
  for (const p of prereqs) {
    if (await isAncestor(p.commit, 'HEAD', dir)) {
      merged.push(p)
      continue
    }
    try {
      await git([...MAOP_IDENT, 'merge', '--quiet', '--no-edit', '-m', `Merge verified prerequisite '${p.title}' (${p.taskId})`, p.commit], dir)
      merged.push(p)
    } catch (err) {
      const files = await conflictedFiles(dir)
      await ok(['merge', '--abort'], dir)
      if (files.length === 0) throw err // not a content conflict (e.g. a dirty tree): an ordinary setup failure
      const involved: { taskId: string; title: string }[] = []
      for (const m of merged) {
        const touched = await changedFiles(dir, base.commit, m.commit)
        if (files.some((f) => touched.has(f))) involved.push({ taskId: m.taskId, title: m.title })
      }
      const own = await revParse('HEAD', dir)
      const ownTouched = own && own !== base.commit ? await changedFiles(dir, base.commit, own) : new Set<string>()
      const mergedTouched = new Set<string>()
      for (const m of merged) for (const f of await changedFiles(dir, base.commit, m.commit)) mergedTouched.add(f)
      const ownPart = files.some((f) => ownTouched.has(f) && !mergedTouched.has(f)) ? ` and this task's own branch ${branch}` : ''
      involved.push({ taskId: p.taskId, title: p.title })
      const message =
        `${PREREQUISITE_CONFLICT} the verified commits of ${involved.map((i) => `'${i.title}' (${i.taskId})`).join(', ')}${ownPart} ` +
        `conflict in ${files.join(', ')}. The task did not start; fix one of the prerequisites or replan the parent so they do not change the same lines, then revise this task.`
      ws.conflict = { message, tasks: involved, files }
      return ws
    }
  }
  ws.prerequisites = merged
  if (merged.length) {
    notes.push(
      `Your prerequisites' verified commits are already merged into this branch: ${merged.map((m) => `'${m.title}' (${m.taskId}) ${m.commit.slice(0, 12)}`).join('; ')}. Build on them; do not redo their work.`
    )
  }
  return ws
}

// ---------------------------------------------------------------------------
// Integration
// ---------------------------------------------------------------------------

export type IntegrationResult =
  | { ok: true; commit: string; branch: string; merges: string[]; dir: string; rescued: string[] }
  | { ok: false; conflict: { children: { taskId: string; title: string }[]; files: string[] }; dir: string; rescued: string[] }

export function integrationDir(config: Pick<MaopConfig, 'workspacesDir'>, parentId: string): string {
  return join(config.workspacesDir, `${parentId}.integrate`)
}

export function integrationBranch(parentId: string): string {
  return `maop/integrate/${parentId}`
}

/**
 * Build a parent's integration branch: from the base, merge every code
 * child's exact verified commit in plan order (a child already contained in
 * the branch, e.g. one built on its prerequisite, is skipped). Rebuilt from
 * scratch every time, so a crash mid-merge leaves nothing to recover; any
 * commit (or uncommitted tracked change) someone made in the old checkout
 * that the hub lacks is first saved under refs/maop/rescue/<parentId>.integrate/<n>
 * and returned in `rescued`; if that fails the old checkout is kept. On
 * success the integrated commit is saved to the hub under the integration
 * branch before anything is recorded; a conflict aborts and names the
 * children whose changes meet in the conflicting files.
 */
export async function integrate(config: Pick<MaopConfig, 'workspacesDir'>, hub: string, plan: IntegrationPlan & { base: BaseRef }): Promise<IntegrationResult> {
  const dir = integrationDir(config, plan.parent.id)
  const branch = integrationBranch(plan.parent.id)
  let rescued: string[] = []
  if (existsSync(dir) && (await isWorkingTreeRoot(dir))) rescued = await rescueToHub(dir, hub, `${plan.parent.id}.integrate`, { withDirty: true })
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(config.workspacesDir, { recursive: true })
  await git(['clone', '--quiet', '--no-checkout', hub, dir])
  await ensureIdentity(dir)
  const code = plan.parts.filter((p) => p.kind === 'git' && p.commit)
  await fetchCommits(dir, [plan.base.commit, ...code.map((p) => p.commit!)])
  await git(['checkout', '--quiet', '-B', branch, plan.base.commit], dir)
  const merges: string[] = []
  const merged: typeof code = []
  for (const part of code) {
    if (await isAncestor(part.commit!, 'HEAD', dir)) {
      merges.push(`'${part.title}' (${part.taskId}) ${part.commit!.slice(0, 12)}: already contained`)
      merged.push(part)
      continue
    }
    try {
      await git([...MAOP_IDENT, 'merge', '--quiet', '--no-edit', '-m', `Integrate '${part.title}' (${part.taskId})`, part.commit!], dir)
      merges.push(`'${part.title}' (${part.taskId}) ${part.commit!.slice(0, 12)}: merged`)
      merged.push(part)
    } catch (err) {
      const files = await conflictedFiles(dir)
      await ok(['merge', '--abort'], dir)
      if (files.length === 0) throw err
      const children: { taskId: string; title: string }[] = []
      for (const m of merged) {
        const touched = await changedFiles(dir, plan.base.commit, m.commit!)
        if (files.some((f) => touched.has(f))) children.push({ taskId: m.taskId, title: m.title })
      }
      children.push({ taskId: part.taskId, title: part.title })
      return { ok: false, conflict: { children, files }, dir, rescued }
    }
  }
  const commit = (await revParse('HEAD', dir))!
  await saveToHub(dir, hub, commit, branch)
  return { ok: true, commit, branch, merges, dir, rescued }
}

// ---------------------------------------------------------------------------
// Result: publication, diff, owner actions
// ---------------------------------------------------------------------------

/** `maop/<slug>-<shortid>`: the local branch a PRD's verified result is published as. */
export function resultBranchName(root: Pick<Task, 'id' | 'title'>): string {
  return `maop/${slugify(root.title).slice(0, 40).replace(/-+$/, '')}-${root.id.slice(-6)}`
}

/**
 * Publish a verified result into the project repository as a new local
 * branch, by fetching from the hub straight into refs/heads: no checkout, the
 * working tree, index and current branch are never touched. An existing
 * branch at the same commit is the same publication (idempotent); one at a
 * different commit is never moved — the next free name is used.
 */
export async function publishResult(repo: string, hub: string, commit: string, preferred: string): Promise<{ branch: string; commit: string; existed: boolean }> {
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? preferred : `${preferred}-${n}`
    const at = await revParse(`refs/heads/${name}`, repo)
    if (at === commit) return { branch: name, commit, existed: true }
    if (at) continue
    await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', hub, `${commit}:refs/heads/${name}`], repo)
    const now = await revParse(`refs/heads/${name}`, repo)
    if (now !== commit) throw new Error(`publishing ${commit} as ${name} in ${repo} did not take effect`)
    return { branch: name, commit, existed: false }
  }
  throw new Error(`no free branch name for ${preferred} in ${repo}`)
}

export interface DiffView {
  stat: string
  files: { path: string; added: number | null; removed: number | null }[]
  diff: string | null
  truncated: boolean
  bytes: number
}

/** The diff of `commit` against `base`, read from the first repository that has both. */
export async function resultDiff(repos: string[], base: string, commit: string, opts: { withDiff: boolean; maxBytes?: number }): Promise<DiffView | null> {
  const max = opts.maxBytes ?? 200_000
  for (const repo of repos) {
    if (!existsSync(repo)) continue
    if (!(await hasCommit(base, repo)) || !(await hasCommit(commit, repo))) continue
    const stat = (await git(['diff', '--stat', base, commit], repo)).trimEnd()
    const files = (await git(['diff', '--numstat', base, commit], repo))
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [a, r, ...p] = l.split('\t')
        return { path: p.join('\t'), added: a === '-' ? null : Number(a), removed: r === '-' ? null : Number(r) }
      })
    let diff: string | null = null
    let truncated = false
    let bytes = 0
    if (opts.withDiff) {
      const full = await git(['diff', base, commit], repo)
      bytes = Buffer.byteLength(full)
      truncated = full.length > max
      diff = truncated ? full.slice(0, max) : full
    }
    return { stat, files, diff, truncated, bytes }
  }
  return null
}

export async function listRemotes(repo: string): Promise<{ name: string; url: string }[]> {
  const out: { name: string; url: string }[] = []
  try {
    const seen = new Set<string>()
    for (const line of (await git(['remote', '-v'], repo)).split('\n')) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
      if (m && !seen.has(m[1]!)) {
        seen.add(m[1]!)
        out.push({ name: m[1]!, url: m[2]! })
      }
    }
  } catch {
    // none
  }
  return out
}

/** The worktree (if any) that has `branch` checked out, from `git worktree list`. */
async function checkedOutAt(repo: string, branch: string): Promise<string | null> {
  try {
    const out = await git(['worktree', 'list', '--porcelain'], repo)
    let path: string | null = null
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
      else if (line === `branch refs/heads/${branch}`) return path
    }
  } catch {
    // older git or bare: treat as not checked out
  }
  return null
}

/**
 * A worktree of `repo` in the middle of an operation on `branch` — a rebase
 * or bisect of it (HEAD detached meanwhile), or a merge / cherry-pick /
 * revert while it is checked out. Moving the branch then would be undone or
 * tangled by the owner's next `--continue`.
 */
async function operationOn(repo: string, branch: string): Promise<{ worktree: string; op: string } | null> {
  let out: string
  try {
    out = await git(['worktree', 'list', '--porcelain'], repo)
  } catch {
    return null
  }
  const full = `refs/heads/${branch}`
  const read = (f: string) => {
    try {
      return readFileSync(f, 'utf8').trim()
    } catch {
      return null
    }
  }
  const entries: { path: string; branch: string | null }[] = []
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) entries.push({ path: line.slice('worktree '.length), branch: null })
    else if (line.startsWith('branch ') && entries.length) entries[entries.length - 1]!.branch = line.slice('branch '.length)
  }
  for (const e of entries) {
    if (!existsSync(e.path)) continue
    let gitDir: string
    try {
      gitDir = (await git(['rev-parse', '--absolute-git-dir'], e.path)).trim()
    } catch {
      continue
    }
    for (const d of ['rebase-merge', 'rebase-apply']) {
      const head = read(join(gitDir, d, 'head-name'))
      if (head === full) return { worktree: e.path, op: 'a rebase' }
    }
    const bisect = read(join(gitDir, 'BISECT_START'))
    if (bisect !== null && (bisect === branch || bisect === full)) return { worktree: e.path, op: 'a bisect' }
    if (e.branch === full) {
      for (const [f, op] of [
        ['MERGE_HEAD', 'a merge'],
        ['CHERRY_PICK_HEAD', 'a cherry-pick'],
        ['REVERT_HEAD', 'a revert'],
      ] as const) {
        if (existsSync(join(gitDir, f))) return { worktree: e.path, op }
      }
    }
  }
  return null
}

export type MergeOutcome =
  | { ok: true; branch: string; mergedAs: string; fastForward: boolean; alreadyMerged: boolean; updatedCheckout: string | null }
  | { ok: false; refused: string }

/**
 * Merge a published result into the base branch of the project repository,
 * only when that is safe without the owner: a fast-forward, or a merge commit
 * Git can make with no conflicts (built with merge-tree, outside any working
 * tree). When the base branch is checked out, its working tree must be clean
 * and is then fast-forwarded to the new tip; any other branch is moved with a
 * compare-and-swap ref update. A branch being rebased, bisected, merged,
 * cherry-picked or reverted in any worktree is refused. Refusals say why and
 * change nothing.
 */
export async function mergeResult(repo: string, baseBranch: string, commit: string, message: string): Promise<MergeOutcome> {
  const tip = await revParse(`refs/heads/${baseBranch}`, repo)
  if (!tip) return { ok: false, refused: `the base branch ${baseBranch} does not exist in ${repo}` }
  if (!(await hasCommit(commit, repo))) return { ok: false, refused: `commit ${commit} is not in ${repo}; publish the result first` }
  if (await isAncestor(commit, tip, repo)) return { ok: true, branch: baseBranch, mergedAs: tip, fastForward: false, alreadyMerged: true, updatedCheckout: null }
  const busy = await operationOn(repo, baseBranch)
  if (busy) {
    return {
      ok: false,
      refused: `${baseBranch} is in the middle of ${busy.op} in ${busy.worktree}. Finish or abort it first (${busy.op === 'a bisect' ? 'git bisect reset' : `git ${busy.op.slice(2)} --continue or --abort`}), then merge again.`,
    }
  }
  const wt = await checkedOutAt(repo, baseBranch)
  if (wt) {
    const dirty = (await git(['status', '--porcelain', '--untracked-files=no'], wt)).split('\n').filter(Boolean)
    if (dirty.length) {
      return {
        ok: false,
        refused: `${baseBranch} is checked out in ${wt} with ${dirty.length} uncommitted change${dirty.length === 1 ? '' : 's'} (${dirty.slice(0, 5).map((l) => l.slice(3)).join(', ')}${dirty.length > 5 ? ', …' : ''}). Commit or stash them, then merge again.`,
      }
    }
  }
  let next = commit
  let fastForward = true
  if (!(await isAncestor(tip, commit, repo))) {
    fastForward = false
    let tree: string
    try {
      tree = (await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', tip, commit], repo)).split('\n')[0]!.trim()
    } catch (err) {
      const out = String((err as { stdout?: string }).stdout ?? '')
      const files = out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
      if (files.length || (err as GitError).code === 1) {
        return {
          ok: false,
          refused: `merging into ${baseBranch} needs conflict resolution in ${files.length ? files.join(', ') : 'some files'} (${baseBranch} changed since the work started). Merge it yourself: git -C ${repo} merge <result branch>.`,
        }
      }
      throw err
    }
    next = (await git([...MAOP_IDENT, 'commit-tree', tree, '-p', tip, '-p', commit, '-m', message], repo)).trim()
  }
  if (wt) {
    // clean tree: let Git move the checkout forward (refuses rather than overwrite untracked files)
    try {
      await git(['merge', '--ff-only', '--quiet', next], wt)
    } catch (err) {
      return { ok: false, refused: `could not update the checkout of ${baseBranch} in ${wt}: ${(err as GitError).stderr || String(err)}` }
    }
  } else {
    await git(['update-ref', '-m', 'maop: merge verified result', `refs/heads/${baseBranch}`, next, tip], repo)
  }
  return { ok: true, branch: baseBranch, mergedAs: next, fastForward, alreadyMerged: false, updatedCheckout: wt }
}

/** True when `branch` on `remote` is at `commit` (the push already happened). */
export async function remoteHas(repo: string, remote: string, branch: string, commit: string): Promise<boolean> {
  try {
    const out = (await git(['ls-remote', remote, `refs/heads/${branch}`], repo)).trim()
    return out.split(/\s+/)[0] === commit
  } catch {
    return false
  }
}

export async function pushResult(repo: string, remote: string, branch: string): Promise<{ remote: string; branch: string; commit: string }> {
  const commit = await revParse(`refs/heads/${branch}`, repo)
  if (!commit) throw new Error(`branch ${branch} is not in ${repo}`)
  await git(['push', '--quiet', remote, `refs/heads/${branch}:refs/heads/${branch}`], repo)
  return { remote, branch, commit }
}

export async function addRemote(repo: string, name: string, url: string): Promise<{ name: string; url: string; existed: boolean }> {
  const existing = (await listRemotes(repo)).find((r) => r.name === name)
  if (existing) {
    if (existing.url === url) return { name, url, existed: true }
    throw new Error(`remote ${name} already exists in ${repo} with URL ${existing.url}`)
  }
  await git(['remote', 'add', name, url], repo)
  return { name, url, existed: false }
}

/** Commit files into a workspace (tests and the mock runner): writes or appends, then commits. */
export async function commitFiles(dir: string, files: Record<string, string>, message: string, opts: { append?: Record<string, string> } = {}): Promise<string> {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  for (const [rel, content] of Object.entries(opts.append ?? {})) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    appendFileSync(join(dir, rel), content)
  }
  const paths = [...Object.keys(files), ...Object.keys(opts.append ?? {})]
  await git(['add', '--', ...paths], dir)
  await git([...MAOP_IDENT, 'commit', '--quiet', '-m', message], dir)
  return (await revParse('HEAD', dir))!
}
