/**
 * Pass criteria for the pool demos, computed only from the shared record. A
 * demo passes on what the record shows happened, never on what its own loop
 * managed to sample while it ran.
 */
import { EVENT, PLANNER_ROLE, type Delivery, type EventRecord, type Store, type Task } from '@maop/core'

export interface EvidenceOptions {
  /** Fetch an API path from the orchestrator that serves this record (HTTP, or an in-process app). */
  fetchPath: (path: string) => Promise<Response>
  /** Deliverables the PRD asked for: each must be a distinct linked child whose title or summary matches. */
  expected: { name: string; pattern: RegExp }[]
}

export interface EvidenceCheck {
  id:
    | 'completed'
    | 'project'
    | 'planner-dependencies'
    | 'parallel'
    | 'dependency-order'
    | 'independent'
    | 'handoff'
    | 'parent-links'
    | 'pool-only'
    | 'self-exit'
  ok: boolean
  detail: string
}

/** One successful execute run, from claim to recorded delivery. */
interface Span {
  task: Task
  agentId: string
  startMs: number
  endMs: number
}

function allEvents(store: Store): EventRecord[] {
  const out: EventRecord[] = []
  let afterSeq = 0
  for (;;) {
    const page = store.listEvents({ afterSeq, limit: 1000 })
    if (page.length === 0) return out
    out.push(...page)
    afterSeq = page[page.length - 1]!.seq
  }
}

function executeSpans(store: Store, task: Task): Span[] {
  const claims = new Map(store.listClaims(task.id).map((c) => [c.id, c]))
  return store
    .listRuns({ taskId: task.id })
    .filter((r) => r.step === 'execute' && r.transition === 'delivered')
    .map((r) => ({
      task,
      agentId: r.agentId,
      startMs: Date.parse(claims.get(r.claimId)!.claimedAt),
      endMs: Date.parse(r.createdAt),
    }))
}

/**
 * Evaluate a finished planned run. Call it BEFORE stopping the pool: the
 * self-exit check requires every worker to have already stopped by itself.
 */
export async function evaluatePoolRun(store: Store, parentId: string, opts: EvidenceOptions): Promise<EvidenceCheck[]> {
  const parent = store.getTask(parentId)!
  const kids = store.listTasks({ parentId })
  const tree = [parent, ...kids]
  const events = allEvents(store)
  const checks: EvidenceCheck[] = []
  const check = (id: EvidenceCheck['id'], ok: boolean, detail: string) => checks.push({ id, ok, detail })

  const unfinished = tree.filter((t) => t.state !== 'done')
  check(
    'completed',
    kids.length > 0 && unfinished.length === 0,
    unfinished.length
      ? unfinished.map((t) => `'${t.title}' is ${t.state}`).join(', ')
      : `parent and ${kids.length} planned job(s) are done`
  )

  const strays = kids.filter((k) => k.project !== parent.project)
  check(
    'project',
    strays.length === 0,
    strays.length
      ? strays.map((k) => `'${k.title}' is in project ${k.project}, not ${parent.project}`).join('; ')
      : `every planned job is in the parent's project, ${parent.project}`
  )

  // The plan itself must carry the dependencies: made by a planner claim, with
  // no task revised afterwards to wire them up.
  const planned = store.listRuns({ taskId: parentId }).find((r) => r.role === PLANNER_ROLE && r.transition === 'planned')
  const siblingIds = new Set(kids.map((k) => k.id))
  const dependents = kids.filter((k) => k.deps.some((d) => siblingIds.has(d)))
  const revised = events.filter((e) => e.type === EVENT.TASK_REVISED && tree.some((t) => t.id === e.taskId))
  check(
    'planner-dependencies',
    planned !== undefined && dependents.length > 0 && revised.length === 0,
    !planned
      ? 'no planner run produced a plan'
      : revised.length
        ? `${revised.length} task revision(s): dependencies must come from the plan alone`
        : dependents.length === 0
          ? 'the plan created no dependency between its jobs'
          : dependents
              .map((k) => `'${k.title}' depends on ${k.deps.map((d) => `'${store.getTask(d)?.title ?? d}'`).join(' + ')}`)
              .join('; ')
  )

  const spans = kids.flatMap((k) => executeSpans(store, k))
  let overlap: { a: Span; b: Span; ms: number } | undefined
  for (const a of spans) {
    for (const b of spans) {
      if (a.task.id >= b.task.id || a.agentId === b.agentId) continue
      const ms = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs)
      if (ms > 0 && (!overlap || ms > overlap.ms)) overlap = { a, b, ms }
    }
  }
  check(
    'parallel',
    overlap !== undefined,
    overlap
      ? `'${overlap.a.task.title}' (${overlap.a.agentId}) and '${overlap.b.task.title}' (${overlap.b.agentId}) ` +
          `executed at the same time for ${(overlap.ms / 1000).toFixed(1)}s`
      : 'no two planned jobs were ever executing at the same time on different workers'
  )

  const early: string[] = []
  for (const k of dependents) {
    const starts = store.listClaims(k.id).filter((c) => c.step === 'execute').map((c) => Date.parse(c.claimedAt))
    for (const depId of k.deps) {
      const pass = store.listVerifications(depId).find((v) => v.verdict === 'pass')
      if (!pass || starts.some((s) => s < Date.parse(pass.createdAt))) {
        early.push(`'${k.title}' started before '${store.getTask(depId)?.title ?? depId}' was verified`)
      }
    }
  }
  check(
    'dependency-order',
    dependents.length === 0 || early.length === 0,
    early.length ? early.join('; ') : 'no dependent job started before its dependencies were verified'
  )

  const selfVerified = tree.filter((t) => {
    const runs = store.listRuns({ taskId: t.id })
    const executed = runs.find((r) => r.step === 'execute' && r.transition === 'delivered')
    const verified = runs.find((r) => r.step === 'verify' && r.transition === 'verified')
    return !executed || !verified || executed.agentId === verified.agentId
  })
  check(
    'independent',
    selfVerified.length === 0,
    selfVerified.length
      ? `no independent verification for ${selfVerified.map((t) => `'${t.title}'`).join(', ')}`
      : 'every delivery was verified by a different worker'
  )

  // The handoff held end to end: every task recorded its criteria, and its
  // passing verification has exactly one result with evidence per recorded
  // criterion id, against a named exact version (no derived criteria).
  const handoffProblems: string[] = []
  for (const t of tree) {
    if (t.acceptanceCriteria.length === 0) {
      handoffProblems.push(`'${t.title}' recorded no acceptance criteria`)
      continue
    }
    const v = store.listVerifications(t.id).filter((x) => x.verdict === 'pass').at(-1)
    if (!v) continue // reported by 'completed' / 'independent'
    const ids = v.criteria.map((c) => c.id ?? '')
    const want = t.acceptanceCriteria.map((c) => c.id)
    if (JSON.stringify([...ids].sort()) !== JSON.stringify([...want].sort())) {
      handoffProblems.push(`'${t.title}' was verified against ${ids.join(', ') || 'nothing'}, not its recorded ${want.join(', ')}`)
    } else if (v.criteria.some((c) => !c.evidence?.trim())) {
      handoffProblems.push(`'${t.title}' has a criterion verified without evidence`)
    } else if (!v.subject) {
      handoffProblems.push(`'${t.title}' verification names no exact version`)
    }
  }
  const criteriaCount = tree.reduce((n, t) => n + t.acceptanceCriteria.length, 0)
  check(
    'handoff',
    handoffProblems.length === 0,
    handoffProblems.length
      ? handoffProblems.join('; ')
      : `${tree.length} task(s) carried ${criteriaCount} recorded criteria; each verification reported one result with evidence per criterion id, against an exact version`
  )

  const links = await checkParentLinks(store, parent, kids, opts)
  check('parent-links', links.problems.length === 0, links.problems.length ? links.problems.join('; ') : links.ok)

  const workers = store.listWorkers()
  const foreign = workers.filter((w) => !w.id.startsWith('agent:pool-'))
  check(
    'pool-only',
    workers.length > 0 && foreign.length === 0,
    foreign.length ? `non-pool worker(s): ${foreign.map((w) => w.id).join(', ')}` : `${workers.length} worker(s), all pool-started`
  )

  const idsOf = (type: string) => events.filter((e) => e.type === type)
  const stops = new Map(idsOf(EVENT.POOL_WORKER_STOPPED).map((e) => [e.data['workerId'], e.data]))
  const started = idsOf(EVENT.POOL_WORKER_STARTED).map((e) => String(e.data['workerId']))
  const unclean = started.filter((id) => {
    const stop = stops.get(id)
    return !stop || stop['code'] !== 0 || stop['signal'] !== null
  })
  const stillOnline = workers.filter((w) => w.status !== 'offline')
  check(
    'self-exit',
    started.length > 0 && unclean.length === 0 && stillOnline.length === 0,
    unclean.length
      ? unclean
          .map((id) => {
            const stop = stops.get(id)
            return stop ? `${id} stopped with code ${stop['code']}, signal ${stop['signal']}` : `${id} is still running`
          })
          .join('; ')
      : stillOnline.length
        ? `still online: ${stillOnline.map((w) => w.id).join(', ')}`
        : `${started.length} worker(s) each exited on their own with code 0, unsignalled`
  )

  return checks
}

/**
 * The parent's verified delivery must link every planned child's exact verified
 * version; every link must resolve through the API to that same version; and
 * each expected deliverable must be a distinct, non-empty linked artifact.
 */
async function checkParentLinks(
  store: Store,
  parent: Task,
  kids: Task[],
  opts: EvidenceOptions
): Promise<{ problems: string[]; ok: string }> {
  const problems: string[] = []
  const passing = (taskId: string) => store.listVerifications(taskId).filter((v) => v.verdict === 'pass' && v.deliveryId).at(-1)
  const parentPass = passing(parent.id)
  const delivered = parentPass ? store.getDelivery(parentPass.deliveryId!) : undefined
  if (!delivered) return { problems: ['the parent has no verified delivery'], ok: '' }
  const links = delivered.artifact.links ?? []
  if (links.length === 0) return { problems: ["the parent's verified delivery links no finished work"], ok: '' }

  const resolved = new Map<string, Delivery>()
  for (const kid of kids) {
    const mine = links.filter((l) => l.taskId === kid.id)
    const want = passing(kid.id)
    if (mine.length !== 1) {
      problems.push(`'${kid.title}' has ${mine.length} links on the parent, not 1`)
      continue
    }
    const link = mine[0]!
    if (!want || link.deliveryId !== want.deliveryId || link.verificationId !== want.id) {
      problems.push(`the link for '${kid.title}' is not its verified version (${link.deliveryId})`)
      continue
    }
    let body: { delivery?: Delivery; task?: { id: string }; verifications?: { id: string; verdict: string }[] }
    try {
      const res = await opts.fetchPath(link.href)
      if (!res.ok) {
        problems.push(`${link.href} answered ${res.status}`)
        continue
      }
      body = (await res.json()) as typeof body
    } catch (err) {
      problems.push(`${link.href} did not resolve: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    const recorded = store.getDelivery(link.deliveryId)
    const sameVersion =
      body.delivery?.id === link.deliveryId &&
      body.task?.id === kid.id &&
      JSON.stringify(body.delivery?.artifact) === JSON.stringify(recorded?.artifact) &&
      body.verifications?.some((v) => v.id === want.id && v.verdict === 'pass')
    if (!sameVersion) {
      problems.push(`${link.href} does not resolve to the verified version of '${kid.title}'`)
      continue
    }
    resolved.set(kid.id, body.delivery!)
  }
  const stray = links.filter((l) => !kids.some((k) => k.id === l.taskId))
  if (stray.length) problems.push(`links to tasks outside this plan: ${stray.map((l) => l.taskId).join(', ')}`)

  // each expected deliverable gets its own linked artifact (augmenting-path matching)
  const candidates = opts.expected.map((e) =>
    kids.filter((k) => {
      const d = resolved.get(k.id)
      return d !== undefined && e.pattern.test(`${k.title}\n${d.artifact.summary}`) && hasDeliverable(d)
    })
  )
  const holder = new Map<string, number>()
  const assign = (e: number, seen: Set<string>): boolean => {
    for (const k of candidates[e]!) {
      if (seen.has(k.id)) continue
      seen.add(k.id)
      const h = holder.get(k.id)
      if (h === undefined || assign(h, seen)) {
        holder.set(k.id, e)
        return true
      }
    }
    return false
  }
  const found: string[] = []
  opts.expected.forEach((e, i) => {
    if (!assign(i, new Set())) problems.push(`no linked artifact with a deliverable is the ${e.name}`)
  })
  for (const [taskId, e] of holder) found.push(`${opts.expected[e]!.name} → '${kids.find((k) => k.id === taskId)!.title}'`)
  return {
    problems,
    ok: `${links.length} link(s) resolve to the verified versions: ${found.join(', ')}`,
  }
}

/** The artifact carries the work itself: inline content, a commit, or file paths. */
function hasDeliverable(d: Delivery): boolean {
  const a = d.artifact
  return (a.content ?? '').trim() !== '' || (a.kind === 'git' && Boolean(a.commit)) || (a.kind === 'files' && (a.paths?.length ?? 0) > 0)
}
