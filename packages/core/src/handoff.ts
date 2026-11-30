/**
 * The handoff contract (guiding principle 1): what a task must record before
 * any worker may claim it, and what a verification must show before a task
 * may be verified. One contract for direct, planned, and retried work: the
 * store applies it at creation, revision and plan application; the
 * orchestrator holds queued work that fails it; claimNext enforces it.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** A recorded acceptance criterion: observable, with a stable id. */
export interface Criterion {
  id: string
  text: string
  /** Where it came from: a PRD line (`doc:…#L12`) or a PRD criterion id. Null when written directly. */
  source: string | null
}

/**
 * Accepted on input: plain text, a criterion object, or a reference to a
 * criterion of the source PRD (the root task's criteria, e.g. `PRD-2`),
 * which the store resolves and persists as text.
 */
export const CriterionInputSchema = z.union([
  z.string().min(1),
  z.object({ id: z.string().min(1).optional(), text: z.string().min(1), source: z.string().nullable().optional() }),
  z.object({ ref: z.string().min(1) }),
])
export type CriterionInput = z.infer<typeof CriterionInputSchema>

/**
 * Normalize criteria to stable ids. Explicit ids are kept. Otherwise a
 * criterion whose text matches a prior one keeps the prior id, and new ones
 * get the next `AC-n`. References are resolved through `resolveRef`; the
 * refs it cannot resolve are returned in `unresolved`.
 */
export function normalizeCriteria(
  inputs: readonly (CriterionInput | Criterion)[],
  prior: readonly Criterion[] = [],
  resolveRef: (ref: string) => Criterion | undefined = () => undefined
): { criteria: Criterion[]; unresolved: string[] } {
  const byText = new Map(prior.map((c) => [norm(c.text), c.id]))
  const used = new Set<string>()
  let next = Math.max(0, ...[...prior.map((c) => c.id), ...inputs.flatMap((i) => (typeof i === 'object' && 'id' in i && i.id ? [i.id] : []))]
    .map((id) => /^AC-(\d+)$/.exec(id)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number))
  const criteria: Criterion[] = []
  const unresolved: string[] = []
  for (const input of inputs) {
    let text: string
    let source: string | null = null
    let id: string | undefined
    if (typeof input === 'string') {
      text = input
    } else if ('ref' in input) {
      const target = resolveRef(input.ref)
      if (!target) {
        unresolved.push(input.ref)
        continue
      }
      text = target.text
      source = target.source
    } else {
      text = input.text
      source = input.source ?? null
      id = input.id
    }
    id ??= byText.get(norm(text))
    if (id === undefined || used.has(id)) id = `AC-${++next}`
    used.add(id)
    criteria.push({ id, text, source })
  }
  return { criteria, unresolved }
}

/** Legacy rows stored criteria as plain strings: give them positional ids on read. */
export function criteriaFromRow(raw: unknown): Criterion[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((c, i): Criterion[] => {
    if (typeof c === 'string') return c.trim() ? [{ id: `AC-${i + 1}`, text: c, source: null }] : []
    if (c && typeof c === 'object' && typeof c.id === 'string' && typeof c.text === 'string') {
      return [{ id: c.id, text: c.text, source: typeof c.source === 'string' ? c.source : null }]
    }
    return []
  })
}

function norm(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** What a claim will do with the task: plan it, execute it, or verify its delivery. */
export type HandoffPurpose = 'plan' | 'execute' | 'verify'

export type HandoffField =
  | 'title'
  | 'outcome'
  | 'owner'
  | 'acceptanceCriteria'
  | 'scope'
  | 'deliverable'
  | 'role'
  | 'context'
  | 'deps'

export interface HandoffGap {
  field: HandoffField
  message: string
  /** Who can resolve it: the accountable owner when one is recorded. */
  resolver: string
  nextAction: string
}

/** The task fields the contract reads. */
export interface HandoffSubject {
  id?: string
  title: string
  outcome: string
  owner: string
  role?: string | null
  deliverable: string
  acceptanceCriteria: readonly Criterion[]
  scope: Record<string, unknown>
  context: readonly string[]
  deps: readonly string[]
}

/** A `doc:` reference pinned to the exact content it names. */
export const VERSIONED_DOC_RE = /^doc:.+@sha256:[0-9a-f]{64}$/

export function versionedDocRef(path: string, content: string | Buffer): string {
  return `doc:${path}@sha256:${createHash('sha256').update(content).digest('hex')}`
}

/** The path of a `doc:` reference, without its version. */
export function docRefPath(ref: string): string {
  return ref.replace(/^doc:/, '').replace(/@sha256:[0-9a-f]{64}$/, '')
}

function hasScope(scope: Record<string, unknown>): boolean {
  const text = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  const list = (v: unknown) => Array.isArray(v) && v.some(text)
  return text(scope['notes']) || text(scope['repo']) || text(scope['workspace']) || list(scope['paths']) || list(scope['constraints'])
}

/**
 * Every gap between `task` and a complete handoff for `purpose`. Empty means
 * claimable. Planning needs no role or deliverable: a brief is ready for a
 * scoped planning assignment before its implementation role is known.
 */
export function assessHandoff(task: HandoffSubject, purpose: HandoffPurpose, ctx: { depExists: (id: string) => boolean }): HandoffGap[] {
  const resolver = task.owner.trim() || 'whoever releases this task'
  const ref = task.id ?? '<id>'
  const revise = (what: string) => `${resolver} records ${what}: maop task revise ${ref} --file patch.json`
  const gaps: HandoffGap[] = []
  const gap = (field: HandoffField, message: string, nextAction = revise(field)) => gaps.push({ field, message, resolver, nextAction })

  if (!task.title.trim()) gap('title', 'no title')
  if (!task.outcome.trim()) gap('outcome', 'no outcome: what done means is not recorded')
  if (!task.owner.trim()) gap('owner', 'no accountable owner', `record an owner: maop task revise ${ref} --file patch.json`)
  // a whitespace-only criterion is not observable: it counts as none, and its
  // presence beside real ones is still a gap
  const blank = task.acceptanceCriteria.filter((c) => c.text.trim() === '')
  if (task.acceptanceCriteria.length === blank.length) {
    gap(
      'acceptanceCriteria',
      'no acceptance criteria recorded',
      purpose === 'verify'
        ? `${resolver} confirms them on a traceable revision: maop task confirm-criteria ${ref} --criterion "…"`
        : revise('observable acceptance criteria')
    )
  } else if (blank.length) {
    gap('acceptanceCriteria', `acceptance criteria ${blank.map((c) => c.id).join(', ')} are blank; every criterion must be observable`)
  } else if (new Set(task.acceptanceCriteria.map((c) => c.id)).size !== task.acceptanceCriteria.length) {
    gap('acceptanceCriteria', 'acceptance criteria ids are not unique')
  }
  if (!hasScope(task.scope)) gap('scope', 'no scope recorded (notes, repo, paths, constraints or workspace)')
  const unversioned = task.context.filter((c) => c.startsWith('doc:') && !VERSIONED_DOC_RE.test(c))
  if (unversioned.length) gap('context', `source reference not pinned to a version: ${unversioned.join(', ')}`)
  const missing = task.deps.filter((d) => !ctx.depExists(d))
  if (missing.length) gap('deps', `prerequisite not found: ${missing.join(', ')}`)
  if (purpose === 'execute') {
    if (!task.role) gap('role', 'no catalog role assigned')
    if (!task.deliverable.trim()) gap('deliverable', 'no expected deliverable recorded')
  }
  return gaps
}

/** The gaps in words a person reads on the dashboard, for notes and blocked reasons. */
export function describeGaps(gaps: readonly HandoffGap[]): string {
  return gaps.map((g) => g.message).join('; ')
}

/** Result of one criterion as a verifier reported it. */
export interface ReportedResult {
  id?: string
  criterion?: string
  status: 'pass' | 'fail' | 'unchecked'
  evidence?: string
}

/**
 * Problems that keep a verification from counting: a recorded criterion with
 * no result, a result for a criterion that was never recorded (the verifier
 * must not invent criteria), duplicate results, and missing evidence. For a
 * `pass` verdict every criterion must also have passed. Results match by id,
 * then by exact text.
 */
export function checkVerification(
  recorded: readonly Criterion[],
  results: readonly ReportedResult[],
  verdict: 'pass' | 'fail'
): { problems: string[]; matched: (ReportedResult & { id: string; criterion: string })[] } {
  const problems: string[] = []
  if (recorded.length === 0) problems.push('no acceptance criteria are recorded on this task')
  const byText = new Map(recorded.map((c) => [norm(c.text), c]))
  const byId = new Map(recorded.map((c) => [c.id, c]))
  const seen = new Map<string, ReportedResult>()
  for (const r of results) {
    const c = (r.id ? byId.get(r.id) : undefined) ?? (r.criterion ? byText.get(norm(r.criterion)) : undefined)
    if (!c) {
      problems.push(`${r.id ?? r.criterion ?? '(unnamed)'}: not a recorded criterion`)
      continue
    }
    if (seen.has(c.id)) problems.push(`${c.id}: more than one result`)
    seen.set(c.id, r)
  }
  const matched: (ReportedResult & { id: string; criterion: string })[] = []
  for (const c of recorded) {
    const r = seen.get(c.id)
    if (!r) {
      problems.push(`${c.id}: no result`)
      continue
    }
    if (!r.evidence?.trim()) problems.push(`${c.id}: no evidence`)
    if (verdict === 'pass' && r.status !== 'pass') problems.push(`${c.id}: ${r.status}`)
    matched.push({ ...r, id: c.id, criterion: c.text })
  }
  if (verdict === 'fail' && matched.length === recorded.length && matched.every((r) => r.status === 'pass')) {
    problems.push('verdict is fail but every criterion passed')
  }
  return { problems, matched }
}

/**
 * Problems with a delivery as evidence of an exact version: inline text needs
 * its content stored; code needs a commit SHA and the checks that were run.
 */
export function checkDeliveryVersion(artifact: { kind: string; content?: string; commit?: string }, checks: readonly unknown[]): string[] {
  const problems: string[] = []
  if (artifact.kind === 'text' && !artifact.content?.trim()) problems.push('inline text delivery has no stored content')
  if (artifact.kind === 'git') {
    if (!artifact.commit || !/^[0-9a-f]{7,40}$/i.test(artifact.commit)) problems.push('code delivery has no commit SHA')
    if (checks.length === 0) problems.push('code delivery records no checks')
  }
  return problems
}

/** Material fields: only the accountable owner may change them. */
export const MATERIAL_FIELDS = ['outcome', 'acceptanceCriteria', 'owner'] as const

export class HandoffAuthorityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HandoffAuthorityError'
  }
}
