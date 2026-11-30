/**
 * Intake and release — the one implementation the CLI (`maop intake`) and the
 * dashboard (New PRD, Release) both call, so a PRD brought in from either is
 * recorded, targeted and released the same way.
 *
 *   draft    parse a document's handoff (title, criteria, scope, deliverable)
 *            and report its gaps. Pure.
 *   target   where released work will land: the project, its repository, the
 *            base branch and the base commit agents start from. Read-only.
 *   intake   copy the document into the state directory and record the task:
 *            a draft parks in 'intake' (project recorded, no base pinned); a
 *            release pins the base on the root task's scope.
 *   release  release a parked draft: the base is pinned at release time.
 *
 * The base is the committed HEAD of the project repository at release time
 * (scope.baseBranch + scope.baseCommit). Uncommitted changes are never part of
 * it. A project that is archived, whose repository is gone, or that has no
 * commit to start from is not releasable.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import type { MaopConfig } from './config.ts'
import { assessHandoff, describeGaps, versionedDocRef, type Criterion, type HandoffGap } from './handoff.ts'
import { displayPath, repoStatus } from './projects.ts'
import { SETTING, type Project } from './registry.ts'
import type { Store } from './store.ts'
import type { Task, TaskSpecInput } from './types.ts'

// ---------------------------------------------------------------------------
// Document parsing
// ---------------------------------------------------------------------------

/**
 * First unindented '# ' heading outside fenced code blocks, or undefined.
 * Lines inside ``` fences and indented lines (code or nested content) never count.
 */
export function extractH1(text: string): string | undefined {
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // Test before trimming: an indented '# ' is code or quotation, not the title.
    if (line.startsWith('# ')) return line.slice(2).trim()
  }
  return undefined
}

/** The body of each '## ' section, keyed by lower-cased heading, with the line each body starts after. */
function sections(text: string): Map<string, { line: number; body: string[] }> {
  const out = new Map<string, { line: number; body: string[] }>()
  let current: { line: number; body: string[] } | null = null
  let inFence = false
  text.split('\n').forEach((line, i) => {
    if (/^\s*```/.test(line)) inFence = !inFence
    const h = !inFence && /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      current = { line: i + 1, body: [] }
      out.set(h[1]!.replace(/\*\*/g, '').trim().toLowerCase(), current)
    } else if (/^#\s/.test(line) && !inFence) {
      current = null
    } else if (current) {
      ;(current as { body: string[] }).body.push(line)
    }
  })
  return out
}

function paragraph(sec: { body: string[] } | undefined): string {
  return (sec?.body ?? []).join('\n').trim().replace(/\n{2,}/g, '\n')
}

/**
 * The handoff a PRD records about itself: its acceptance criteria (list items
 * or table rows of an "Acceptance criteria" / "Acceptance checks" section,
 * recorded as PRD-n with the source line), its scope, and its deliverables.
 */
export function extractHandoff(text: string, docRef: string): { criteria: Criterion[]; scope: string; deliverable: string } {
  const secs = sections(text)
  const criteria: Criterion[] = []
  for (const name of ['acceptance criteria', 'acceptance checks']) {
    const sec = secs.get(name)
    if (!sec) continue
    sec.body.forEach((raw, k) => {
      const lineNo = sec.line + 1 + k
      const clean = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim()
      let item: string | null = null
      const li = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw)
      if (li) item = clean(li[1]!)
      else if (/^\s*\|/.test(raw) && !/^\s*\|[\s|:-]+\|\s*$/.test(raw)) {
        const cells = raw.trim().replace(/^\||\|$/g, '').split('|').map(clean)
        const header = sec.body.slice(0, k).every((l) => !/^\s*\|/.test(l))
        if (!header && cells.some(Boolean)) item = cells.length > 1 ? `${cells[0]}: ${cells.slice(1).join(' ')}` : cells[0]!
      }
      if (item) criteria.push({ id: `PRD-${criteria.length + 1}`, text: item, source: `${docRef}#L${lineNo}` })
    })
  }
  return {
    criteria,
    scope: paragraph(secs.get('scope')),
    deliverable: paragraph(secs.get('deliverables') ?? secs.get('deliverable') ?? secs.get('what to produce')),
  }
}

// ---------------------------------------------------------------------------
// Projects for intake
// ---------------------------------------------------------------------------

/** A reason intake or release is refused, in the owner's terms. */
export interface ReleaseProblem {
  code: 'unknown-project' | 'archived' | 'repo-missing' | 'not-a-repo' | 'no-commits' | 'gaps' | 'not-a-draft' | 'not-a-root'
  message: string
  hint?: string
}

export class IntakeError extends Error {
  constructor(
    readonly problems: ReleaseProblem[],
    readonly target?: ReleaseTarget,
    readonly gaps: HandoffGap[] = []
  ) {
    super(problems.map((p) => p.message).join('; '))
    this.name = 'IntakeError'
  }
}

/**
 * The project intake selects when none is named: the owner's default project
 * setting when it names an active registered project, else config.project.
 */
export function defaultProjectId(store: Store, config: Pick<MaopConfig, 'project'>): string {
  const set = store.projects.getSetting(SETTING.DEFAULT_PROJECT)
  const p = set ? store.projects.get(set) : undefined
  return p && p.status === 'active' ? p.id : config.project
}

/** Resolve a requested project id through the registry (config.project is always known). */
export function resolveIntakeProject(store: Store, config: Pick<MaopConfig, 'project'>, requested?: string | null): Project {
  const id = requested?.trim() || defaultProjectId(store, config)
  // the configured project always exists, even before it has a task
  store.projects.registerLegacy(config.project)
  const project = store.projects.get(id)
  if (!project) {
    const known = store.projects.list().map((p) => p.id)
    throw new IntakeError([
      {
        code: 'unknown-project',
        message: `unknown project "${id}"`,
        hint: known.length
          ? `known projects: ${known.join(', ')} (add one with maop projects open|clone|new)`
          : 'add one with maop projects open|clone|new',
      },
    ])
  }
  return project
}

// ---------------------------------------------------------------------------
// Release target
// ---------------------------------------------------------------------------

/** The base agents start from: the committed HEAD of the project repository. */
export interface ReleaseBase {
  /** null when HEAD is detached. */
  branch: string | null
  commit: string
  short: string
}

/** Where released work lands, shown to the owner before every release. */
export interface ReleaseTarget {
  /** True when a release would be accepted (problems is empty). */
  ok: boolean
  project: { id: string; name: string; status: string; path: string | null; displayPath: string } | null
  /** 'repo': work lands as commits on a branch from `base`; 'inline': no repository, inline deliverables only. */
  mode: 'repo' | 'inline' | null
  base: ReleaseBase | null
  /** Uncommitted changes in the repository (never visible to agents). */
  dirtyCount: number
  /** Always-true caveat for repo projects, shown with every target. */
  notice: string | null
  warnings: string[]
  problems: ReleaseProblem[]
}

export const UNCOMMITTED_NOTICE = 'Agents start from the committed base only: uncommitted changes in the repository are not visible to them.'

/** Where a release into `projectId` would land, and whether it is allowed. Never writes. */
export async function releaseTarget(store: Store, projectId: string): Promise<ReleaseTarget> {
  const project = store.projects.get(projectId)
  const target: ReleaseTarget = { ok: false, project: null, mode: null, base: null, dirtyCount: 0, notice: null, warnings: [], problems: [] }
  if (!project) {
    const known = store.projects.list().map((p) => p.id)
    target.problems.push({
      code: 'unknown-project',
      message: `unknown project "${projectId}"`,
      hint: known.length ? `known projects: ${known.join(', ')}` : 'add a project first (maop projects open|clone|new)',
    })
    return target
  }
  target.project = { id: project.id, name: project.name, status: project.status, path: project.path, displayPath: displayPath(project.path) }
  if (project.status === 'archived') {
    target.problems.push({
      code: 'archived',
      message: `project "${project.name}" is archived`,
      hint: `unarchive it first (maop projects unarchive ${project.id}, or Projects → Unarchive)`,
    })
  }
  if (!project.path) {
    target.mode = 'inline'
    target.warnings.push(
      `Project "${project.name}" has no repository: agents produce inline deliverables (text), not commits. ` +
        `Give it one with maop projects relink ${project.id} <path>.`
    )
  } else {
    target.mode = 'repo'
    target.notice = UNCOMMITTED_NOTICE
    const repo = await repoStatus(project.path)
    const relink = `relink the project to where the repository is now (maop projects relink ${project.id} <path>, or Projects → Relink)`
    if (!repo.exists) {
      target.problems.push({ code: 'repo-missing', message: `the repository folder ${displayPath(project.path)} no longer exists`, hint: relink })
    } else if (!repo.isRepo) {
      target.problems.push({ code: 'not-a-repo', message: `${displayPath(project.path)} is no longer a Git repository root`, hint: relink })
    } else if (!repo.hasCommits || !repo.head) {
      target.problems.push({
        code: 'no-commits',
        message: `the repository at ${displayPath(project.path)} has no commits, so there is no base to start from`,
        hint: 'commit something first (git commit --allow-empty -m "start" works)',
      })
    } else {
      target.base = { branch: repo.branch, commit: repo.head, short: repo.head.slice(0, 7) }
      target.dirtyCount = repo.dirtyCount
      if (repo.dirtyCount > 0) {
        target.warnings.push(`${repo.dirtyCount} uncommitted change(s) in ${displayPath(project.path)} will not be visible to agents. Commit them first if the work depends on them.`)
      }
      if (!repo.branch) target.warnings.push(`HEAD is detached; work starts from commit ${target.base.short}.`)
    }
  }
  target.ok = target.problems.length === 0
  return target
}

/**
 * The scope keys a release pins on the root task (consumed by the harness).
 * The repository is the project's path at release time: a draft saved before
 * a relink carries the old path, which is replaced, so the base and the
 * repository always come from the same place. An explicit other repository
 * is kept.
 */
function pinnedScope(store: Store, scope: Record<string, unknown>, project: Project, base: ReleaseBase | null): Record<string, unknown> {
  const next: Record<string, unknown> = { ...scope }
  const repo = store.git.currentRepo(project, typeof next['repo'] === 'string' ? next['repo'] : undefined)
  if (repo) next['repo'] = repo
  if (base) {
    if (base.branch) next['baseBranch'] = base.branch
    else delete next['baseBranch']
    next['baseCommit'] = base.commit
  }
  return next
}

function releaseEventData(target: ReleaseTarget): Record<string, unknown> {
  return {
    release: {
      project: target.project?.id ?? null,
      repo: target.project?.path ?? null,
      baseBranch: target.base?.branch ?? null,
      baseCommit: target.base?.commit ?? null,
    },
  }
}

// ---------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------

export interface IntakeInput {
  /** The document text. */
  text: string
  /** Exact bytes to copy (default: the text as UTF-8). */
  bytes?: Buffer
  /** Original file name, for the durable copy's name (default "prd.md"). */
  fileName?: string
  title?: string
  outcome?: string
  /** Accountable owner actor, e.g. "human:mike". */
  owner?: string
  /** Extra criteria, appended to the document's own. */
  criteria?: string[]
  scope?: string
  deliverable?: string
  /** Project id; default: defaultProjectId(). */
  project?: string
  priority?: number
  /** Release now (pin the base, queue for planning); otherwise park as a draft. */
  dispatch?: boolean
}

export interface IntakeDraft {
  title: string
  outcome: string
  owner: string
  scope: string
  deliverable: string
  criteria: Criterion[]
  project: string
  gaps: HandoffGap[]
}

/** Parse the document and the given fields into a handoff, with its gaps. Pure but for the project lookup. */
export function draftIntake(store: Store, config: Pick<MaopConfig, 'project'>, input: IntakeInput, project?: Project): IntakeDraft {
  const bytes = input.bytes ?? Buffer.from(input.text, 'utf8')
  const pending = extractHandoff(input.text, versionedDocRef('<copy>', bytes))
  const extra = (input.criteria ?? []).map((c) => c.trim()).filter(Boolean)
  const criteria: Criterion[] = [...pending.criteria, ...extra.map((text, i) => ({ id: `AC-${i + 1}`, text, source: null }))]
  const title = (input.title?.trim() || extractH1(input.text) || basename(input.fileName ?? 'PRD', extname(input.fileName ?? ''))).trim()
  const scope = (input.scope ?? pending.scope).trim()
  const deliverable = (input.deliverable ?? pending.deliverable).trim()
  const projectId = project?.id ?? (input.project?.trim() || defaultProjectId(store, config))
  const repo = project?.path ?? store.projects.get(projectId)?.path ?? null
  const gaps = assessHandoff(
    {
      title,
      outcome: (input.outcome ?? '').trim(),
      owner: (input.owner ?? '').trim(),
      deliverable,
      acceptanceCriteria: criteria,
      scope: { ...(scope ? { notes: scope } : {}), ...(repo ? { repo } : {}) },
      context: [],
      deps: [],
    },
    'plan',
    { depExists: () => true }
  )
  return { title, outcome: (input.outcome ?? '').trim(), owner: (input.owner ?? '').trim(), scope, deliverable, criteria, project: projectId, gaps }
}

/** Everything the owner sees before saving or releasing: the parsed handoff, its gaps, and the release target. */
export async function previewIntake(store: Store, config: Pick<MaopConfig, 'project'>, input: IntakeInput): Promise<{ draft: IntakeDraft; target: ReleaseTarget }> {
  let project: Project | undefined
  try {
    project = resolveIntakeProject(store, config, input.project)
  } catch (err) {
    if (!(err instanceof IntakeError)) throw err
  }
  const draft = draftIntake(store, config, input, project)
  return { draft, target: await releaseTarget(store, draft.project) }
}

export interface IntakeResult {
  task: Task
  docRef: string
  draft: IntakeDraft
  target: ReleaseTarget
  /** True when the task was released (base pinned, queued for planning). */
  released: boolean
}

/**
 * Bring a document in. A draft always parks in 'intake' and records the
 * project only. A release refuses (IntakeError) unless the handoff is
 * complete and the target is releasable, then pins the base on the task.
 * An archived or unknown project is refused either way.
 */
export async function intakeDocument(store: Store, config: Pick<MaopConfig, 'project' | 'dbPath'>, input: IntakeInput, actor: string): Promise<IntakeResult> {
  if (input.text.trim() === '') throw new IntakeError([{ code: 'gaps', message: 'the document is empty: nothing to intake' }])
  const project = resolveIntakeProject(store, config, input.project)
  const draft = draftIntake(store, config, input, project)
  const target = await releaseTarget(store, project.id)
  if (project.status === 'archived') throw new IntakeError(target.problems, target)
  if (input.dispatch) {
    const problems: ReleaseProblem[] = []
    if (draft.gaps.length) {
      problems.push({ code: 'gaps', message: `the handoff is incomplete: ${describeGaps(draft.gaps)}`, hint: 'fill in the missing fields, or save it as a draft and finish it later' })
    }
    problems.push(...target.problems)
    if (problems.length) throw new IntakeError(problems, target, draft.gaps)
  }

  // Copy the doc next to the db as the durable record; the original stays put.
  // Absolute path on purpose: workers run in their own workspaces, and every
  // local worker can read an absolute path. Versioned: the reference names the
  // exact bytes copied.
  const bytes = input.bytes ?? Buffer.from(input.text, 'utf8')
  const docsDir = join(dirname(config.dbPath), 'docs')
  mkdirSync(docsDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  const fileName = input.fileName?.trim() || 'prd.md'
  const ext = extname(fileName) || '.md'
  const slug = basename(fileName, extname(fileName)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'doc'
  let copyPath = join(docsDir, `${stamp}-${slug}${ext}`)
  for (let n = 2; existsSync(copyPath); n++) copyPath = join(docsDir, `${stamp}-${slug}-${n}${ext}`)
  writeFileSync(copyPath, bytes)
  const docRef = versionedDocRef(copyPath, bytes)
  const placeholder = versionedDocRef('<copy>', bytes)

  const scope: Record<string, unknown> = draft.scope ? { notes: draft.scope } : {}
  const spec: TaskSpecInput = {
    title: draft.title,
    outcome: draft.outcome,
    owner: draft.owner,
    deliverable: draft.deliverable,
    // extra criteria (no source) go in as text: the store numbers them
    acceptanceCriteria: draft.criteria.map((c) => (c.source === null ? c.text : { ...c, source: c.source.replace(placeholder, docRef) })),
    scope: input.dispatch ? pinnedScope(store, scope, project, target.base) : scope,
    project: project.id,
    context: [docRef],
  } as TaskSpecInput
  if (input.priority !== undefined) spec.priority = input.priority
  // Role omitted on purpose: decomposition belongs to the planner. A draft
  // parks in 'intake' (hold) even when complete.
  const task = store.createTask(spec, actor, input.dispatch ? { eventData: releaseEventData(target) } : { hold: true })
  return { task, docRef, draft, target, released: !!input.dispatch && task.state !== 'intake' }
}

/** Where releasing parked draft `taskId` would land, with its handoff gaps. */
export async function draftReleaseTarget(store: Store, taskId: string): Promise<{ task: Task; target: ReleaseTarget; gaps: HandoffGap[]; problems: ReleaseProblem[] }> {
  const task = store.getTask(taskId)
  if (!task) throw new Error(`no task ${taskId}`)
  const target = await releaseTarget(store, task.project)
  const problems: ReleaseProblem[] = []
  if (task.parentId) problems.push({ code: 'not-a-root', message: `${task.id} is part of another PRD; only a PRD (a root task) is released` })
  if (task.state !== 'intake') problems.push({ code: 'not-a-draft', message: `${task.id} is not a draft (it is ${task.state.replace(/_/g, ' ')})` })
  // the gaps the task would have with the project's repository recorded as its scope
  const project = store.projects.get(task.project)
  const subject = project?.path && !task.scope.repo ? { ...task, scope: { ...task.scope, repo: project.path } } : task
  const gaps = store.handoffGaps(subject, 'plan')
  if (gaps.length) problems.push({ code: 'gaps', message: `the handoff is incomplete: ${describeGaps(gaps)}`, hint: 'revise the draft to fill them in (maop task revise)' })
  problems.push(...target.problems)
  return { task, target, gaps, problems }
}

/**
 * Release a parked draft: re-check the target now, pin the base on its
 * scope, and queue it for planning (a traceable revision, reason "released").
 */
export async function releaseDraft(store: Store, taskId: string, actor: string): Promise<{ task: Task; target: ReleaseTarget }> {
  const { task, target, gaps, problems } = await draftReleaseTarget(store, taskId)
  if (problems.length) throw new IntakeError(problems, target, gaps)
  const project = store.projects.get(task.project)!
  const revised = store.reviseTask(task.id, { scope: pinnedScope(store, task.scope, project, target.base) } as Partial<TaskSpecInput>, 'released', actor, {
    eventData: releaseEventData(target),
    release: true,
  })
  if (!revised) throw new IntakeError([{ code: 'not-a-draft', message: `${task.id} can no longer be released` }], target)
  return { task: revised, target }
}
