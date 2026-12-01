/**
 * Project setup rules — the one implementation the CLI and the dashboard API
 * both call, so a project set up from either behaves the same.
 *
 * Three ways in, each previewed before anything touches disk:
 *   open    an existing local repository, in place (never copied or changed)
 *   clone   a repository URL into a destination, or <Projects folder>/<repo name>
 *   create  a new local repository (git init + one empty commit, so branches
 *           have a base) in a destination, or <Projects folder>/<name>
 *
 * Collision rule: clone and create only ever write into a directory that does
 * not exist or is empty (create may also init a non-empty folder that is not
 * yet a repository: git init adds .git and leaves every existing file alone).
 * Nothing is ever overwritten. A folder with a .git in any form that Git
 * cannot read is refused as damaged-repo (never "initialized over"). A
 * project may neither sit inside nor contain another project or MAOP itself.
 * A failed clone/create removes only what it made: clones land in a temp
 * sibling and are renamed into place; create claims the folder and its .git
 * with non-recursive mkdirs, so a concurrent setup's work is never deleted.
 */
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { SETTING, slugify, type Project, type ProjectRegistry } from './registry.ts'

const execFileP = promisify(execFile)
const GIT_TIMEOUT_MS = 10 * 60_000

export type SetupMode = 'open' | 'clone' | 'create'

export interface SetupInput {
  mode: SetupMode
  /** open: the repository path. clone/create: optional destination. */
  path?: string
  /** clone: the repository URL (or a local path to a repository). */
  url?: string
  /** Display name; defaults to the folder / repository name. */
  name?: string
}

export interface SetupProblem {
  code:
    | 'missing-path'
    | 'missing-url'
    | 'bad-url'
    | 'no-projects-folder'
    | 'path-not-found'
    | 'not-a-directory'
    | 'not-a-repo'
    | 'not-repo-root'
    | 'path-exists'
    | 'already-a-repo'
    | 'damaged-repo'
    | 'contains-project'
    | 'contains-maop'
    | 'inside-project'
    | 'inside-workspaces'
    | 'git-missing'
  message: string
  /** What to do about it, in the owner's terms. */
  hint?: string
}

export interface SetupPreview {
  ok: boolean
  mode: SetupMode
  /** The project id that would be registered (or the existing one). */
  id: string
  name: string
  /** The resolved absolute destination / repository path. */
  path: string | null
  /** Where the path came from: given, or the Projects folder default. */
  pathSource: 'given' | 'projects-folder' | null
  /** Plain-language steps that will run. */
  actions: string[]
  problems: SetupProblem[]
  warnings: string[]
  /** Set when the path is already a registered project: setup is a no-op that returns it. */
  existing?: Project
  /** A free alternative when the destination collides. */
  suggestion?: { path: string; name: string }
  /** open: what agents will see (committed HEAD). */
  repo?: RepoStatus
}

export interface RepoStatus {
  path: string
  exists: boolean
  isRepo: boolean
  /** The repository root when `path` is inside one. */
  toplevel: string | null
  branch: string | null
  head: string | null
  hasCommits: boolean
  /** Uncommitted changes (porcelain lines), which agents never see. */
  dirtyCount: number
  remotes: { name: string; url: string }[]
}

export class ProjectSetupError extends Error {
  constructor(readonly preview: SetupPreview) {
    super(preview.problems.map((p) => p.message).join('; ') || 'project setup failed')
    this.name = 'ProjectSetupError'
  }
}

async function git(args: string[], cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileP('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
    return stdout
  } catch (err) {
    const e = err as Error & { stderr?: string; code?: string }
    if (e.code === 'ENOENT') throw new Error('git is not installed or not on PATH')
    throw new Error(`git ${args[0]} failed: ${e.stderr?.trim() || e.message}`)
  }
}

/** Expand a leading ~ and make absolute (relative to `base`, default cwd). */
export function expandPath(p: string, base: string = process.cwd()): string {
  const t = p.trim()
  if (t === '~') return homedir()
  if (t.startsWith('~/')) return join(homedir(), t.slice(2))
  return isAbsolute(t) ? resolve(t) : resolve(base, t)
}

function real(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    // not created yet: resolve the nearest existing ancestor so comparisons
    // against registered (real) paths still hold on systems with symlinked
    // tmp dirs (macOS /var -> /private/var)
    const parent = dirname(p)
    return parent === p ? p : join(real(parent), basename(p))
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** The repository name a URL implies: .../acme/widget.git -> widget. */
export function repoNameFromUrl(url: string): string {
  const trimmed = url.trim().replace(/[/\\]+$/, '').replace(/\.git$/i, '')
  const last = trimmed.split(/[/\\:]/).filter(Boolean).pop() ?? ''
  return last || 'repo'
}

/** Accepts https/ssh/git/file URLs, scp-style git@host:path, or a local path. Refuses option-looking input. */
export function checkCloneUrl(url: string): string | null {
  const u = url.trim()
  if (!u) return 'a repository URL is required'
  if (u.startsWith('-')) return 'a repository URL cannot start with "-"'
  if (/\s/.test(u)) return 'a repository URL cannot contain spaces'
  if (/^(https?|ssh|git|file):\/\//i.test(u)) return null
  if (/^[\w.-]+@[\w.-]+:.+/.test(u)) return null
  if (u.startsWith('/') || u.startsWith('~') || u.startsWith('.')) return null
  return `"${u}" does not look like a repository URL (https://…, git@host:owner/repo, ssh://…, or a local path)`
}

/** `.git` present in any form (directory, gitfile, or a dangling symlink). */
function hasDotGit(p: string): boolean {
  try {
    lstatSync(join(p, '.git'))
    return true
  } catch {
    return false
  }
}

const DAMAGED_HINT = 'the folder has a .git that Git cannot read (its history may still be inside). Check it with `git fsck` or repair it, then use Open; MAOP will not initialize over it'

function damagedRepo(path: string): SetupProblem {
  return { code: 'damaged-repo', message: `${path} has a .git that is not a readable Git repository`, hint: DAMAGED_HINT }
}

function dirState(p: string): 'missing' | 'empty' | 'nonempty' | 'file' {
  if (!existsSync(p)) return 'missing'
  if (!statSync(p).isDirectory()) return 'file'
  return readdirSync(p).filter((f) => f !== '.DS_Store').length === 0 ? 'empty' : 'nonempty'
}

/** What a path holds, Git-wise. Never writes. */
export async function repoStatus(path: string): Promise<RepoStatus> {
  const status: RepoStatus = { path, exists: existsSync(path), isRepo: false, toplevel: null, branch: null, head: null, hasCommits: false, dirtyCount: 0, remotes: [] }
  if (!status.exists || !statSync(path).isDirectory()) return status
  try {
    status.toplevel = real((await git(['rev-parse', '--show-toplevel'], path)).trim())
  } catch {
    return status
  }
  status.isRepo = status.toplevel === real(path)
  try {
    status.branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], path)).trim() || null
  } catch {
    status.branch = null // detached HEAD
  }
  try {
    status.head = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], path)).trim() || null
    status.hasCommits = !!status.head
  } catch {
    status.hasCommits = false
  }
  try {
    status.dirtyCount = (await git(['status', '--porcelain'], path)).split('\n').filter(Boolean).length
  } catch {
    // leave 0
  }
  try {
    const seen = new Set<string>()
    for (const line of (await git(['remote', '-v'], path)).split('\n')) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
      if (m && !seen.has(m[1]!)) {
        seen.add(m[1]!)
        status.remotes.push({ name: m[1]!, url: m[2]! })
      }
    }
  } catch {
    // no remotes
  }
  return status
}

export interface SetupContext {
  registry: ProjectRegistry
  /** MAOP's own workspaces directory: a project must never live inside it. */
  workspacesDir?: string
  /** Base for relative paths (default cwd). */
  cwd?: string
  /** MAOP's own root (config.root): a project must never contain it. */
  maopRoot?: string
}

/** The Projects folder setting, absolute, or null when the owner has not set one. */
export function projectsFolder(registry: ProjectRegistry): string | null {
  const v = registry.getSetting(SETTING.PROJECTS_FOLDER)
  return v ? expandPath(v) : null
}

/** A free sibling of `p`: p-2, p-3, … that does not exist (or is empty) and is not registered. */
function freeSibling(p: string, registry: ProjectRegistry): string {
  for (let n = 2; n < 1000; n++) {
    const cand = `${p}-${n}`
    const st = dirState(cand)
    if ((st === 'missing' || st === 'empty') && !registry.getByPath(real(cand))) return cand
  }
  return `${p}-${Date.now()}`
}

/** Preview a setup: resolve the path and report what would happen. No side effects. */
export async function previewProjectSetup(ctx: SetupContext, input: SetupInput): Promise<SetupPreview> {
  const { registry } = ctx
  const problems: SetupProblem[] = []
  const warnings: string[] = []
  const actions: string[] = []
  const cwd = ctx.cwd ?? process.cwd()
  let path: string | null = null
  let pathSource: SetupPreview['pathSource'] = null
  let defaultName = input.name?.trim() || ''

  if (input.mode === 'open') {
    if (!input.path?.trim()) problems.push({ code: 'missing-path', message: 'a path to the repository is required' })
    else {
      path = expandPath(input.path, cwd)
      pathSource = 'given'
    }
  } else {
    if (input.mode === 'clone') {
      const bad = checkCloneUrl(input.url ?? '')
      if (bad) problems.push({ code: input.url?.trim() ? 'bad-url' : 'missing-url', message: bad })
    }
    if (input.mode === 'create' && !input.path?.trim() && !defaultName) {
      problems.push({ code: 'missing-path', message: 'a name or a destination is required for a new project' })
    }
    const leaf = input.mode === 'clone' ? repoNameFromUrl(input.url ?? '') : slugify(defaultName || 'project')
    if (input.path?.trim()) {
      path = expandPath(input.path, cwd)
      pathSource = 'given'
    } else {
      const folder = projectsFolder(registry)
      if (!folder) {
        problems.push({
          code: 'no-projects-folder',
          message: 'no destination given and no Projects folder is set',
          hint: 'set a Projects folder (maop projects folder <path>, or Projects → Settings in the dashboard), or give a destination',
        })
      } else if (problems.every((p) => p.code !== 'missing-path')) {
        path = join(folder, leaf)
        pathSource = 'projects-folder'
      }
    }
  }
  if (path) path = real(path)
  if (!defaultName) defaultName = path ? basename(path) : input.mode === 'clone' ? repoNameFromUrl(input.url ?? '') : 'project'

  let existing: Project | undefined
  let repo: RepoStatus | undefined
  let suggestion: SetupPreview['suggestion']

  if (path) {
    // a project must never live inside MAOP's workspaces or another project
    if (ctx.workspacesDir && isInside(path, real(ctx.workspacesDir))) {
      problems.push({ code: 'inside-workspaces', message: `${path} is inside MAOP's workspaces folder`, hint: 'choose a folder outside it' })
    }
    existing = registry.getByPath(path)
    if (!existing) {
      const parent = registry.list({ includeArchived: true }).find((p) => p.path && path !== p.path && isInside(path!, p.path))
      if (parent) problems.push({ code: 'inside-project', message: `${path} is inside project "${parent.name}" (${parent.path})`, hint: input.mode === 'open' ? `open ${parent.path} instead` : `choose a folder outside ${parent.path}` })
      // nor contain one (create would git init around it)
      if (input.mode !== 'open') {
        const child = registry.list({ includeArchived: true }).find((p) => p.path && path !== p.path && isInside(p.path, path!))
        if (child) problems.push({ code: 'contains-project', message: `${path} contains project "${child.name}" (${child.path})`, hint: 'choose a folder that does not contain another project' })
      }
    }
    // a project must never contain MAOP itself (its root, config or workspaces)
    const maopRoot = ctx.maopRoot ? real(ctx.maopRoot) : null
    const containsMaop =
      (maopRoot && isInside(maopRoot, path)) ||
      (ctx.workspacesDir && isInside(real(ctx.workspacesDir), path) && !isInside(path, real(ctx.workspacesDir))) ||
      existsSync(join(path, 'maop.config.json')) ||
      existsSync(join(path, '.maop', 'maop.db'))
    if (containsMaop) problems.push({ code: 'contains-maop', message: `${path} contains MAOP's own folder (its configuration, state or workspaces)`, hint: 'choose a folder that does not contain MAOP' })

    if (input.mode === 'open') {
      repo = await repoStatus(path)
      if (!repo.exists) problems.push({ code: 'path-not-found', message: `${path} does not exist`, hint: 'check the path, or use New to create a project there' })
      else if (!statSync(path).isDirectory()) problems.push({ code: 'not-a-directory', message: `${path} is not a folder` })
      else if (!repo.isRepo && hasDotGit(path)) problems.push(damagedRepo(path))
      else if (!repo.toplevel) problems.push({ code: 'not-a-repo', message: `${path} is not a Git repository`, hint: 'use New with this folder to initialize Git in place (existing files are left as they are)' })
      else if (!repo.isRepo) problems.push({ code: 'not-repo-root', message: `${path} is inside the repository at ${repo.toplevel}`, hint: `open ${repo.toplevel} instead` })
      else {
        actions.push(`Register ${path} as a project (nothing is copied or changed)`)
        if (!repo.hasCommits) warnings.push('The repository has no commits yet. Commit something first so agents have a base to branch from.')
        if (repo.dirtyCount > 0) warnings.push(`${repo.dirtyCount} uncommitted change(s). Agents work from committed history only and will not see them.`)
        if (!repo.branch && repo.hasCommits) warnings.push('HEAD is detached; work will branch from the current commit.')
      }
    } else if (!existing) {
      const st = dirState(path)
      if (st === 'file') problems.push({ code: 'path-exists', message: `${path} is a file` })
      else if (st === 'nonempty') {
        const r = await repoStatus(path)
        if (input.mode === 'create' && !r.isRepo && hasDotGit(path)) {
          problems.push(damagedRepo(path))
        } else if (input.mode === 'create' && !r.toplevel) {
          const n = readdirSync(path).filter((f) => f !== '.DS_Store').length
          actions.push(`Initialize Git in ${path} and make an initial empty commit; your ${n} existing file(s) stay untracked`)
          warnings.push(`${path} already has files. They are left exactly as they are and stay untracked until you commit them.`)
        } else if (input.mode === 'create') {
          problems.push({ code: r.isRepo ? 'already-a-repo' : 'not-repo-root', message: r.isRepo ? `${path} is already a Git repository` : `${path} is inside the repository at ${r.toplevel}`, hint: r.isRepo ? 'use Open for an existing repository' : undefined })
        } else {
          const alt = freeSibling(path, registry)
          suggestion = { path: alt, name: basename(alt) }
          problems.push({ code: 'path-exists', message: `${path} already exists and is not empty; nothing will be overwritten`, hint: `use ${alt}, or choose another destination` })
        }
      } else if (input.mode === 'clone') {
        actions.push(`Clone ${input.url} into ${path}`)
      } else {
        actions.push(`Create ${path}`, 'Initialize a Git repository with an initial empty commit')
      }
      if (st === 'empty' && input.mode === 'create') actions.splice(0, actions.length, `Initialize a Git repository in the empty folder ${path} with an initial empty commit`)
      if (st === 'empty' && input.mode === 'clone') actions.splice(0, actions.length, `Clone ${input.url} into the empty folder ${path}`)
    }
  }

  if (existing) {
    // opening (or pointing a clone/create at) a registered path selects it; never a second registration
    const blocking = problems.filter((p) => p.code === 'inside-workspaces')
    // clone/create aimed at a registered project's folder: offer a free sibling
    const alt = input.mode === 'open' || !path ? undefined : freeSibling(path, registry)
    return {
      ok: input.mode === 'open' && blocking.length === 0,
      mode: input.mode,
      id: existing.id,
      name: existing.name,
      path,
      pathSource,
      actions: input.mode === 'open' ? [`Already registered as project "${existing.name}"; nothing to do`] : [],
      problems:
        input.mode === 'open'
          ? blocking
          : [...blocking, { code: 'path-exists', message: `${path} is already project "${existing.name}"`, hint: `use ${alt}, or choose another destination` }],
      warnings,
      existing,
      ...(alt ? { suggestion: { path: alt, name: basename(alt) } } : {}),
      repo,
    }
  }
  const id = registry.freeId(defaultName)
  if (id !== slugify(defaultName)) warnings.push(`A project id "${slugify(defaultName)}" already exists; this one will be "${id}".`)
  if (problems.length) actions.length = 0
  return { ok: problems.length === 0, mode: input.mode, id, name: defaultName, path, pathSource, actions, problems, warnings, suggestion, repo }
}

async function ensureIdentityArgs(dir: string): Promise<string[]> {
  const has = async (k: string) => {
    try {
      return !!(await git(['config', '--get', k], dir)).trim()
    } catch {
      return false
    }
  }
  const args: string[] = []
  if (!(await has('user.name'))) args.push('-c', 'user.name=MAOP')
  if (!(await has('user.email'))) args.push('-c', 'user.email=maop@localhost')
  return args
}

/**
 * Run a setup. Re-previews first and refuses (ProjectSetupError carrying the
 * preview) on any problem, so a stale dashboard preview can never overwrite
 * something that appeared since. Opening a registered path returns it.
 */
export async function setupProject(ctx: SetupContext, input: SetupInput, actor: string): Promise<{ project: Project; preview: SetupPreview; created: boolean }> {
  const preview = await previewProjectSetup(ctx, input)
  if (!preview.ok || !preview.path) throw new ProjectSetupError(preview)
  if (preview.existing) return { project: preview.existing, preview, created: false }
  const path = preview.path
  // Remove only what this call made, never something already there or made
  // concurrently: every path below is claimed atomically (a fresh temp dir,
  // a non-recursive mkdir) before anything is written into it.
  let tmp: string | null = null // clone: the temp sibling cloned into
  let madeDir = false // create: this call created the project folder
  let madeGit = false // create: this call created path/.git
  const cleanup = () => {
    try {
      if (tmp) rmSync(tmp, { recursive: true, force: true })
      if (madeDir) rmSync(path, { recursive: true, force: true })
      else if (madeGit) rmSync(join(path, '.git'), { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
  const refuse = (message: string): never => {
    throw new ProjectSetupError({ ...preview, ok: false, actions: [], problems: [{ code: 'path-exists', message, hint: 'choose another destination' }] })
  }
  let remoteUrl: string | null = null
  try {
    if (input.mode === 'clone') {
      mkdirSync(dirname(path), { recursive: true })
      const url = input.url!.trim()
      const src = url.startsWith('~') || url.startsWith('.') ? expandPath(url, ctx.cwd) : url
      tmp = mkdtempSync(join(dirname(path), '.maop-clone-'))
      await git(['clone', '--quiet', '--', src, tmp])
      placeClone(tmp, path, refuse)
      tmp = null
      remoteUrl = url
    } else if (input.mode === 'create') {
      mkdirSync(dirname(path), { recursive: true })
      try {
        mkdirSync(path)
        madeDir = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        if (dirState(path) === 'file') refuse(`${path} is a file`)
      }
      try {
        mkdirSync(join(path, '.git')) // claims .git: fails if anything is there, in any form
        madeGit = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') refuse(`${path} gained a .git while setting up; nothing was changed`)
        throw err
      }
      try {
        await git(['init', '--quiet', '-b', 'main'], path)
      } catch {
        await git(['init', '--quiet'], path) // git < 2.28 has no -b
      }
      const ident = await ensureIdentityArgs(path)
      await git([...ident, 'commit', '--quiet', '--allow-empty', '-m', 'Initialize project'], path)
    } else {
      const status = preview.repo
      remoteUrl = status?.remotes.find((r) => r.name === 'origin')?.url ?? status?.remotes[0]?.url ?? null
    }
  } catch (err) {
    if (input.mode !== 'open') cleanup()
    if (err instanceof ProjectSetupError) throw err
    const p = { ...preview, ok: false, problems: [{ code: 'git-missing' as const, message: err instanceof Error ? err.message : String(err) }] }
    throw new ProjectSetupError(p)
  }
  const source = input.mode === 'open' ? 'opened' : input.mode === 'clone' ? 'cloned' : 'created'
  const project = ctx.registry.register({ id: preview.id, name: preview.name, path: real(path), source, remoteUrl }, actor)
  return { project, preview, created: true }
}

/**
 * Move a finished clone into place. rename(2) replaces only a missing or
 * empty directory, so a destination something else filled meanwhile is
 * refused (the caller deletes only its temp clone). An "empty" destination
 * holding just .DS_Store gets the clone's entries moved in one by one.
 */
function placeClone(tmp: string, path: string, refuse: (m: string) => never): void {
  try {
    renameSync(tmp, path)
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOTDIR') throw err
  }
  if (dirState(path) !== 'empty') refuse(`${path} is no longer empty; nothing was overwritten`)
  const moved: string[] = []
  for (const f of readdirSync(tmp)) {
    if (existsSync(join(path, f))) {
      for (const m of moved) renameSync(join(path, m), join(tmp, m))
      refuse(`${path} is no longer empty; nothing was overwritten`)
    }
    renameSync(join(tmp, f), join(path, f))
    moved.push(f)
  }
  rmSync(tmp, { recursive: true, force: true })
}

/** The path separator-safe display form of a path under the home directory (~/…). */
export function displayPath(p: string | null): string {
  if (!p) return ''
  const home = homedir()
  return p === home ? '~' : p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p
}
