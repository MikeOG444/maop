/**
 * Project code delivery, orchestrator side: the asynchronous loop that does
 * the Git work the synchronous routing tick cannot.
 *
 *  1. Conflicts the owner answered: an approved integration-conflict decision
 *     sends its parent back to be integrated again (store.git.reconcileConflicts).
 *  2. Integration: a parent whose children's verified commits are all in
 *     gets an integration branch built in `<workspacesDir>/<parentId>.integrate`
 *     (hub.ts integrate), saved to the hub, then recorded through the fenced
 *     store.git.recordIntegration — or, on a conflict, recordIntegrationConflict.
 *  3. Publication: a root whose code result passed verification is published
 *     into the project repository as a local branch `maop/<slug>-<id>`.
 *  4. Result actions: publication and the owner's explicit merge / push / add
 *     remote run through the external_actions outbox, each idempotent, each
 *     reconciled against the repository after a crash rather than repeated.
 *
 * Everything is serialized in this process; correctness across processes
 * comes from the fenced store writes and the idempotency keys.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { localCopyStatus, openLocalCopy, revealFolder, type LocalCopy, type RevealApp } from './local-copy.ts'
import {
  checkCloneUrl,
  EVENT,
  INTEGRATION_CONFLICT,
  INTEGRATOR,
  RESULT_ACTION,
  RESULT_ACTION_KINDS,
  type BaseRef,
  type ExternalAction,
  type IntegrationPlan,
  type MaopConfig,
  type PublishCandidate,
  type Store,
  type Task,
} from '@maop/core'
import {
  addRemote,
  ensureHub,
  hubPath,
  integrate,
  integrationDir,
  listRemotes,
  mergeResult,
  publishResult,
  pushResult,
  remoteHas,
  resolveBase,
  resultBranchName,
  resultDiff,
  type DiffView,
} from '@maop/harness'

const ACTOR = INTEGRATOR
/** An in-flight action older than this was abandoned by a process that died: reconcile it. */
const STALE_IN_FLIGHT_MS = 10 * 60_000

export class ResultActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 409
  ) {
    super(message)
    this.name = 'ResultActionError'
  }
}

export interface ResultView {
  prd: { id: string; title: string; state: string }
  project: { id: string; name: string; path: string | null } | null
  /** inline: no repository. pending: no code result yet. conflict: integration stopped for the owner. verifying: delivered, not yet verified. verified: passed, publication pending. published: in the project repo. no-code: the PRD finished with a verified inline (text) result and made no code changes. */
  status: 'inline' | 'pending' | 'conflict' | 'verifying' | 'verified' | 'published' | 'no-code'
  message: string
  repo: string | null
  base: BaseRef | null
  commit: string | null
  /** The branch the result lives on in MAOP's hub (task/… or maop/integrate/…). */
  hubBranch: string | null
  published: { branch: string; commit: string; at: string } | null
  /** The owner's succeeded merge of this result commit, if any (then merge is not offered again). */
  merged: { into: string; commit: string; fastForward: boolean; at: string } | null
  /** The remotes this result branch was pushed to at this commit (push is offered only while some remote lacks it). */
  pushed: { remote: string; branch: string; at: string }[]
  /** The publication of the verified result: latest attempt, how many, why the last failed, when MAOP tries again (null: it does not). */
  publication: { status: string; attempts: number; error: string | null; nextRetryAt: string | null } | null
  delivery: { id: string; summary: string; attempt: number; links: { taskId: string; title: string; deliveryId: string; summary: string }[] } | null
  verification: {
    id: string
    verdict: string
    by: string
    at: string
    evidence: string | null
    criteria: { id?: string; criterion: string; status: string; evidence?: string }[]
  } | null
  checks: { name: string; status: string; detail?: string }[]
  diff: DiffView | null
  workspace: string | null
  /** The owner's local copy of the published result: a folder next to the project with the result branch checked out (made by "Open locally"). */
  local: LocalCopy | null
  remotes: { name: string; url: string }[]
  /** An integration conflict: who, where, and the exact commands that resolve it (`maop task rework <child>` per child, `maop task replan <parent>`). */
  conflict: { decisionId: string | null; children: { taskId: string; title: string }[]; files: string[]; reason: string; commands: string[] } | null
  actions: { id: string; kind: string; status: string; key: string; result: unknown; createdAt: string; updatedAt: string }[]
  commands: { switch: string | null; diff: string | null; log: string | null; open: string | null; openLocal: string | null; merge: string | null; push: string | null; publish: string | null }
}

/** Single-quote a shell argument when it needs it. */
function q(s: string): string {
  return /^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

export class ProjectDelivery {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly noted = new Set<string>()

  constructor(private readonly opts: { store: Store; config: MaopConfig; log?: (msg: string) => void }) {}

  private get store(): Store {
    return this.opts.store
  }

  private log(msg: string): void {
    ;(this.opts.log ?? ((m: string) => console.error(`[maop delivery] ${m}`)))(msg)
  }

  /** Run `fn` after every earlier delivery job of this process. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /** Resolves once queued delivery work is finished. */
  idle(): Promise<void> {
    return this.serial(async () => {})
  }

  /** One pass: conflicts answered, integrations due, results to publish, actions queued. */
  tick(): Promise<void> {
    return this.serial(async () => {
      this.store.git.reconcileConflicts(ACTOR)
      for (const plan of this.store.git.integrationCandidates()) {
        try {
          await this.integrateOne(plan)
        } catch (err) {
          this.noteOnce(plan.parent.id, `integrate:${plan.key}`, `Integration could not run: ${String(err).slice(0, 600)}. It is retried on the next pass.`)
        }
      }
      for (const c of this.store.git.publishCandidates()) this.enqueuePublish(c, c.key)
      await this.drainActions()
    })
  }

  private enqueuePublish(c: Omit<PublishCandidate, 'key'>, key: string): ExternalAction | null {
    return this.store.enqueueExternalAction({
      kind: RESULT_ACTION.PUBLISH,
      idempotencyKey: key,
      taskId: c.root.id,
      payload: {
        action: 'publish',
        projectId: c.project.id,
        repo: c.project.path,
        commit: c.commit,
        branch: resultBranchName(c.root),
        rootId: c.root.id,
        deliveryId: c.verified.delivery.id,
        verificationId: c.verified.verification.id,
      },
    })
  }

  /**
   * The owner asks to publish a verified result again after a failed
   * attempt: enqueued right away (past the automatic backoff and attempt
   * limit) and dispatched. A publication that is pending, running or done is
   * returned as is (`reused`).
   */
  retryPublish(prdId: string, by: string): Promise<{ action: ExternalAction; reused: boolean }> {
    return this.serial(async () => {
      const root = this.root(prdId)
      if (!this.store.git.repoProject(root)?.path) throw new ResultActionError(`${root.title} belongs to a project without a repository; its results are inline text`)
      const result = this.store.git.rootResult(root.id)
      if (!result) throw new ResultActionError(`${root.title} has no verified code result yet`)
      const key = this.store.git.publishKey(root.id, result.commit, { force: true })
      if (!key) return { action: this.store.git.publication(root.id, result.commit)!, reused: true }
      this.store.appendNote(root.id, by, `Asked to publish the verified result again (${key.split('#')[1] ? `attempt ${key.split('#')[1]}` : 'first attempt'}).`)
      this.enqueuePublish(result, key)
      await this.drainActions()
      return { action: this.store.getExternalActionByKey(key)!, reused: false }
    })
  }

  private noteOnce(taskId: string, key: string, text: string): void {
    if (this.noted.has(key)) return
    this.noted.add(key)
    this.store.appendNote(taskId, ACTOR, text)
    this.log(`${taskId}: ${text}`)
  }

  private async integrateOne(first: IntegrationPlan): Promise<void> {
    const hub = await ensureHub(this.opts.config, first.project)
    const base = await resolveBase(this.store, first.parent, first.project, hub, ACTOR)
    // pinning the base can change the plan's key: integrate exactly what will be recorded
    const plan = this.store.git.integrationPlan(first.parent.id)
    if (!plan) return
    const r = await integrate(this.opts.config, hub, { ...plan, base })
    if (r.rescued.length) this.store.appendNote(plan.parent.id, ACTOR, `Before rebuilding ${r.dir}, MAOP saved what was made there into the project hub as ${r.rescued.join(', ')}. That folder is rebuilt by MAOP on each attempt — don't edit it.`)
    if (r.ok) {
      this.store.git.recordIntegration(plan.parent.id, plan.key, { repo: plan.project.path!, branch: r.branch, commit: r.commit, base, merges: r.merges }, ACTOR)
    } else {
      this.store.git.recordIntegrationConflict(plan.parent.id, plan.key, r.conflict, ACTOR)
    }
  }

  // -- the result-action dispatcher ------------------------------------------------

  private async drainActions(): Promise<void> {
    // In doubt (a process died mid-action): reconcile against the repository,
    // never blindly repeat. An in_flight action may belong to another live
    // process (the orchestrator while `maop result` runs, or the other way
    // round), so only one older than STALE_IN_FLIGHT_MS is presumed abandoned
    // — however recently this process started — and it is taken over with a
    // compare-and-set so two processes never both reconcile it.
    const now = Date.now()
    for (const a of this.store.listUnreconciledActions()) {
      if (!RESULT_ACTION_KINDS.includes(a.kind)) continue
      if (a.status !== 'unknown' && now - Date.parse(a.updatedAt) <= STALE_IN_FLIGHT_MS) continue
      const mine = this.store.reclaimExternalAction(a)
      if (mine) await this.execute(mine, true)
    }
    for (;;) {
      const a = this.store.claimNextExternalAction([...RESULT_ACTION_KINDS])
      if (!a) break
      const refusal = this.store.git.dispatchRefusal(a)
      if (refusal) {
        this.store.resolveExternalAction(a.id, 'failed', { refused: refusal })
        continue
      }
      await this.execute(a, false)
    }
  }

  /**
   * Perform (or, reconciling, confirm) one action. Every kind is idempotent
   * against the repository: publication finds its branch, a merge finds the
   * commit already in the base, a push finds the remote branch at the commit.
   */
  private async execute(a: ExternalAction, reconciling: boolean): Promise<void> {
    const p = (a.payload ?? {}) as Record<string, string>
    // the outcome is recorded only while the action is still open; a late
    // duplicate (another process resolved it first) records and notes nothing
    const resolve = (status: 'succeeded' | 'failed', result: unknown): boolean => {
      const ok = this.store.resolveExternalAction(a.id, status, result)
      if (!ok) this.log(`${a.kind} ${a.idempotencyKey}: already resolved elsewhere; outcome ${status} not recorded`)
      return ok
    }
    try {
      switch (a.kind) {
        case RESULT_ACTION.PUBLISH: {
          const project = this.store.projects.get(p.projectId!)
          if (!project?.path) throw new Error(`project ${p.projectId} has no repository`)
          const hub = await ensureHub(this.opts.config, project)
          const out = await publishResult(project.path, hub, p.commit!, p.branch!)
          if (resolve('succeeded', { ...out, reconciled: reconciling || undefined })) {
            this.store.git.noteResult(a.taskId, EVENT.RESULT_PUBLISHED, ACTOR, { repo: project.path, branch: out.branch, commit: out.commit, actionId: a.id })
          }
          return
        }
        case RESULT_ACTION.MERGE: {
          const out = await mergeResult(p.repo!, p.targetBranch!, p.sourceCommit!, `Merge ${p.sourceBranch} (MAOP verified result of ${p.taskId})`)
          if (!out.ok) {
            if (resolve('failed', { refused: out.refused })) this.store.appendNote(a.taskId, ACTOR, `Merge into ${p.targetBranch} refused: ${out.refused}`)
            return
          }
          if (!resolve('succeeded', { ...out, reconciled: reconciling || undefined })) return
          this.store.appendNote(
            a.taskId,
            ACTOR,
            out.alreadyMerged
              ? `${p.sourceBranch} is already contained in ${p.targetBranch} (${out.mergedAs.slice(0, 12)}).`
              : `Merged ${p.sourceBranch} into ${p.targetBranch} as ${out.mergedAs.slice(0, 12)}${out.fastForward ? ' (fast-forward)' : ''}.`
          )
          return
        }
        case RESULT_ACTION.PUSH: {
          if (await remoteHas(p.repo!, p.remote!, p.branch!, p.commit!)) {
            resolve('succeeded', { remote: p.remote, branch: p.branch, commit: p.commit, alreadyPushed: true })
            return
          }
          const out = await pushResult(p.repo!, p.remote!, p.branch!)
          if (resolve('succeeded', out)) this.store.appendNote(a.taskId, ACTOR, `Pushed ${p.branch} to ${p.remote} (${out.commit.slice(0, 12)}).`)
          return
        }
        case RESULT_ACTION.REMOTE: {
          const out = await addRemote(p.repo!, p.name!, p.url!)
          if (resolve('succeeded', out)) this.store.appendNote(a.taskId, ACTOR, `Added remote ${p.name} (${p.url}) to ${p.repo}.`)
          return
        }
      }
      resolve('failed', { error: `unknown result action kind ${a.kind}` })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      resolve('failed', { error: message.slice(0, 2000) })
      this.log(`${a.kind} ${a.idempotencyKey} failed: ${message}`)
    }
  }

  // -- owner actions -------------------------------------------------------------

  /**
   * The owner asks for merge / push / add remote on a PRD's verified result.
   * Recorded as an approved decision plus an outbox action, then dispatched
   * right away; the returned action carries the outcome (or the refusal).
   */
  request(
    prdId: string,
    kind: 'merge' | 'push' | 'remote',
    by: string,
    params: { remote?: string; name?: string; url?: string } = {}
  ): Promise<{ action: ExternalAction; reused: boolean }> {
    return this.serial(async () => {
      const root = this.root(prdId)
      const project = this.store.git.repoProject(root)
      if (!project?.path) throw new ResultActionError(`${root.title} belongs to a project without a repository; its results are inline text`)
      const repo = project.path
      let input: { keyBase: string; payload: Record<string, unknown>; title: string; description: string }
      if (kind === 'remote') {
        const name = params.name?.trim() || 'origin'
        const url = params.url?.trim() ?? ''
        const bad = checkCloneUrl(url)
        if (bad) throw new ResultActionError(bad, 400)
        if (!/^[\w.-]+$/.test(name)) throw new ResultActionError(`"${name}" is not a valid remote name`, 400)
        input = {
          keyBase: `remote:${repo}:${name}:${url}`,
          payload: { action: 'remote', repo, name, url, taskId: root.id },
          title: `Add remote ${name} to ${project.name}`,
          description: `git -C ${repo} remote add ${name} ${url}`,
        }
      } else {
        const result = this.store.git.rootResult(root.id)
        if (!result) throw new ResultActionError(`${root.title} has no verified code result yet`)
        const pub = this.store.git.publication(root.id, result.commit)
        const published = pub?.status === 'succeeded' ? (pub.result as { branch: string }) : null
        if (!published && pub?.status === 'failed') {
          const why = (pub.result as { error?: string; refused?: string } | null)?.error ?? (pub.result as { refused?: string } | null)?.refused ?? 'see maop events'
          throw new ResultActionError(`publishing the verified result of ${root.title} to ${repo} failed (${why}); retry it first: maop result ${root.id} publish`)
        }
        if (!published) throw new ResultActionError(`the verified result of ${root.title} is not published to ${repo} yet; it is published automatically within a few seconds of verification`)
        if (kind === 'merge') {
          const base = result.verified.delivery.artifact.base ?? this.store.git.base(root.id) ?? null
          if (!base?.branch) throw new ResultActionError(`the work started from a detached commit, not a branch; merge ${published.branch} yourself (git -C ${repo} merge ${published.branch})`)
          input = {
            keyBase: `merge:${repo}:${base.branch}:${root.id}:${result.commit}`,
            payload: {
              action: 'merge',
              repo,
              targetBranch: base.branch,
              sourceBranch: published.branch,
              sourceCommit: result.commit,
              taskId: root.id,
              deliveryId: result.verified.delivery.id,
              verificationId: result.verified.verification.id,
              checks: result.verified.delivery.checks,
            },
            title: `Merge ${published.branch} into ${base.branch}`,
            description: `Merge the verified result of '${root.title}' (${result.commit.slice(0, 12)}) into ${base.branch} in ${repo}.`,
          }
        } else {
          const remotes = await listRemotes(repo)
          if (remotes.length === 0) {
            throw new ResultActionError(
              `${repo} has no remote to push to. Add one first: maop result ${root.id} remote add origin <url> ` +
                `(or git -C ${repo} remote add origin <url>), then push again.`
            )
          }
          const remote = params.remote ?? (remotes.some((r) => r.name === 'origin') ? 'origin' : remotes[0]!.name)
          const target = remotes.find((r) => r.name === remote)
          if (!target) throw new ResultActionError(`no remote named ${remote} in ${repo} (remotes: ${remotes.map((r) => r.name).join(', ')})`, 400)
          input = {
            keyBase: `push:${repo}:${remote}:${published.branch}:${result.commit}`,
            payload: { action: 'push', repo, remote, remoteUrl: target.url, branch: published.branch, commit: result.commit, taskId: root.id },
            title: `Push ${published.branch} to ${remote}`,
            description: `git -C ${repo} push ${remote} ${published.branch} (${target.url})`,
          }
        }
      }
      const rec = this.store.git.requestOwnerAction({ rootId: root.id, kind, by, ...input })
      await this.drainActions()
      return { action: this.store.getExternalActionByKey(rec.action.idempotencyKey)!, reused: rec.reused }
    })
  }

  /**
   * "Open locally": check the published result branch out into its own folder
   * next to the project (local-copy.ts) and optionally show it in Finder or VS
   * Code. Owner-initiated and local only: nothing is merged or pushed, the
   * project folder and its branch are untouched. Recorded on the PRD's history.
   */
  async openLocal(prdId: string, by: string, app?: RevealApp): Promise<LocalCopy & { created: boolean; updated: boolean; note: string | null }> {
    const root = this.root(prdId)
    const project = this.store.git.repoProject(root)
    if (!project?.path) throw new ResultActionError(`${root.title} belongs to a project without a repository; its results are inline text`)
    const result = this.store.git.rootResult(root.id)
    if (!result) throw new ResultActionError(`${root.title} has no verified code result yet`)
    const pub = this.store.git.publication(root.id, result.commit)
    if (pub?.status !== 'succeeded') throw new ResultActionError(`the verified result of ${root.title} is not published yet; it is published automatically within a few seconds of verification`)
    const published = pub.result as { branch: string; commit: string }
    let copy: Awaited<ReturnType<typeof openLocalCopy>>
    try {
      copy = await openLocalCopy(project.path, published.branch, published.commit)
    } catch (err) {
      throw new ResultActionError(err instanceof Error ? err.message : String(err))
    }
    if (copy.created || copy.updated) {
      this.store.appendNote(root.id, by, `local copy of ${published.branch} ${copy.created ? 'made' : 'updated'} at ${copy.path}${copy.note ? ` (${copy.note})` : ''}`)
    }
    if (app) await this.reveal(prdId, app)
    return copy
  }

  /** Show the PRD's local copy in Finder or open it in VS Code. */
  async reveal(prdId: string, app: RevealApp): Promise<void> {
    const view = await this.result(prdId)
    if (!view.local?.exists) throw new ResultActionError('there is no local copy yet: open it locally first')
    try {
      await revealFolder(view.local.path, app)
    } catch (err) {
      throw new ResultActionError(err instanceof Error ? err.message : String(err))
    }
  }

  private root(prdId: string): Task {
    if (!this.store.getTask(prdId)) throw new ResultActionError(`no task ${prdId}`, 404)
    return this.store.rootOf(prdId)
  }

  // -- the result view -----------------------------------------------------------

  /** Everything the owner needs to look at, open and act on a PRD's code result. */
  async result(prdId: string, opts: { diff?: boolean } = {}): Promise<ResultView> {
    const root = this.root(prdId)
    const project = this.store.projects.get(root.project)
    const repoProject = this.store.git.repoProject(root)
    const view: ResultView = {
      prd: { id: root.id, title: root.title, state: root.state },
      project: project ? { id: project.id, name: project.name, path: project.path } : null,
      status: 'pending',
      message: '',
      repo: repoProject?.path ?? null,
      base: null,
      commit: null,
      hubBranch: null,
      published: null,
      merged: null,
      pushed: [],
      publication: null,
      delivery: null,
      verification: null,
      checks: [],
      diff: null,
      workspace: null,
      remotes: [],
      conflict: null,
      actions: [],
      local: null,
      commands: { switch: null, diff: null, log: null, open: null, openLocal: null, merge: null, push: null, publish: null },
    }
    if (!repoProject?.path) {
      view.status = 'inline'
      view.message = 'This project has no repository: its results are inline text (see Results above).'
      return view
    }
    const repo = repoProject.path
    const verified = this.store.git.rootResult(root.id)
    const latest = this.store.latestDelivery(root.id)
    const delivery = verified?.verified.delivery ?? (latest?.artifact.kind === 'git' ? latest : undefined)
    const recorded = delivery?.artifact.base
    view.base = recorded ? { branch: recorded.branch ?? null, commit: recorded.commit } : this.store.git.base(root.id)
    if (delivery) {
      view.commit = delivery.artifact.commit ?? null
      view.hubBranch = delivery.artifact.branch ?? null
      view.checks = delivery.checks
      view.delivery = {
        id: delivery.id,
        summary: delivery.artifact.summary,
        attempt: delivery.attempt,
        links: (delivery.artifact.links ?? []).map((l) => ({ taskId: l.taskId, title: l.title, deliveryId: l.deliveryId, summary: l.summary })),
      }
    }
    if (verified) {
      const v = verified.verified.verification
      view.verification = { id: v.id, verdict: v.verdict, by: v.createdBy, at: v.createdAt, evidence: v.evidence, criteria: v.criteria }
      const attempts = this.store.git.publishAttempts(root.id, verified.commit)
      const pub = this.store.git.publication(root.id, verified.commit)
      if (pub) {
        const r = (pub.result ?? null) as { error?: string; refused?: string } | null
        view.publication = {
          status: pub.status,
          attempts: attempts.length,
          error: pub.status === 'failed' ? (r?.error ?? r?.refused ?? 'unknown error') : null,
          nextRetryAt: pub.status === 'failed' ? this.store.git.nextPublishAt(attempts) : null,
        }
      }
      if (pub?.status === 'succeeded') {
        const r = pub.result as { branch: string; commit: string }
        view.published = { branch: r.branch, commit: r.commit, at: pub.updatedAt }
        view.status = 'published'
        view.message =
          `Verified and published to ${repo} as branch ${r.branch}. Your project folder still shows the branch you have checked out, ` +
          `so the new files are not there yet: Open locally gives you a folder with them, without merging anything.`
      } else {
        view.status = 'verified'
        if (pub?.status === 'failed') {
          const next = view.publication!.nextRetryAt
          view.message =
            `Verified, but publishing to ${repo} failed (attempt ${attempts.length}): ${view.publication!.error}. ` +
            `${next ? `MAOP retries automatically at ${next}; ` : 'MAOP stopped retrying automatically; '}retry now with maop result ${root.id} publish.`
          view.commands.publish = `maop result ${root.id} publish`
        } else {
          view.message = `Verified; publishing to ${repo} as ${resultBranchName(root)}.`
        }
      }
    } else if (root.state === 'blocked' && root.blockedReason?.startsWith(INTEGRATION_CONFLICT)) {
      view.status = 'conflict'
      view.message = root.blockedReason
      const d = this.store.listDecisions({ taskId: root.id, limit: 50 }).find((x) => (x.payload as { type?: string } | null)?.type === 'integration_conflict')
      const payload = (d?.payload ?? {}) as { children?: { taskId: string; title: string }[]; files?: string[] }
      const children = payload.children ?? []
      view.conflict = {
        decisionId: d?.status === 'pending' ? d.id : null,
        children,
        files: payload.files ?? [],
        reason: root.blockedReason,
        commands: [...children.map((c) => `maop task rework ${c.taskId}`), `maop task replan ${root.id} --reason "split the conflicting work"`],
      }
    } else if (delivery && (root.state === 'delivered' || root.state === 'verifying')) {
      view.status = 'verifying'
      view.message = `Code result ${view.commit?.slice(0, 12)} delivered; an independent verifier is checking it.`
    } else if (['verified', 'presented', 'done'].includes(root.state) && this.store.git.verifiedDelivery(root.id)?.delivery.artifact.kind !== 'git') {
      // the PRD finished with a verified inline (text) result: there is no code result to wait for
      view.status = 'no-code'
      view.message = 'This PRD finished with an inline result; it made no code changes (see Results above).'
    } else {
      view.message = 'No code result yet: the result appears here once the PRD’s work is integrated and verified.'
    }
    if (view.base && view.commit) {
      try {
        view.diff = await resultDiff([hubPath(this.opts.config, repoProject.id), repo], view.base.commit, view.commit, { withDiff: opts.diff ?? false })
      } catch (err) {
        this.log(`diff for ${root.id} failed: ${String(err)}`)
      }
    }
    const integ = integrationDir(this.opts.config, root.id)
    const exec = join(this.opts.config.workspacesDir, root.id)
    view.workspace = existsSync(integ) ? integ : existsSync(exec) ? exec : null
    view.remotes = await listRemotes(repo)
    view.actions = this.store.git.resultActions(root.id).map((a) => ({
      id: a.id,
      kind: a.kind,
      status: a.status,
      key: a.idempotencyKey,
      result: a.result,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    }))
    // what the owner already did with this exact result: done actions are not offered again
    if (view.commit) {
      const done = this.store.git.resultActions(root.id).filter((a) => a.status === 'succeeded')
      const merge = done.filter((a) => a.kind === RESULT_ACTION.MERGE && (a.payload as { sourceCommit?: string } | null)?.sourceCommit === view.commit).at(-1)
      if (merge) {
        const p = merge.payload as { targetBranch: string }
        const r = (merge.result ?? {}) as { mergedAs?: string; fastForward?: boolean; alreadyMerged?: boolean }
        view.merged = { into: p.targetBranch, commit: r.mergedAs ?? view.commit, fastForward: !!r.fastForward, at: merge.updatedAt }
      }
      for (const a of done.filter((x) => x.kind === RESULT_ACTION.PUSH && (x.payload as { commit?: string } | null)?.commit === view.commit)) {
        const p = a.payload as { remote: string; branch: string }
        if (!view.pushed.some((x) => x.remote === p.remote)) view.pushed.push({ remote: p.remote, branch: p.branch, at: a.updatedAt })
      }
    }
    const branch = view.published?.branch
    if (branch && view.base) {
      const baseRef = view.base.commit.slice(0, 12)
      view.commands.switch = `git -C ${q(repo)} switch ${q(branch)}`
      view.commands.diff = `git -C ${q(repo)} diff ${baseRef}..${q(branch)}`
      view.commands.log = `git -C ${q(repo)} log --oneline ${baseRef}..${q(branch)}`
      if (!view.merged) view.commands.merge = `maop result ${root.id} merge`
      // pushed to every remote there is: nothing left to push
      if (view.remotes.length === 0 || view.remotes.some((r) => !view.pushed.some((p) => p.remote === r.name))) view.commands.push = `maop result ${root.id} push`
    }
    if (view.merged) view.message += ` Merged into ${view.merged.into} at ${view.merged.commit.slice(0, 12)}${view.merged.fastForward ? ' (fast-forward)' : ''}.`
    for (const p of view.pushed) view.message += ` Pushed ${p.branch} to ${p.remote}.`
    if (branch && view.commit) {
      try {
        view.local = await localCopyStatus(repo, branch, view.published!.commit)
      } catch {
        view.local = null
      }
      view.commands.openLocal = `maop result ${root.id} open`
      if (view.local?.exists) {
        view.commands.open = `code ${q(view.local.path)}`
        view.message = `Verified and published to ${repo} as branch ${branch}. Your local copy is at ${view.local.path}` + (view.local.behind ? ' (a newer result is available: open locally again to update it).' : '.')
      }
    }
    if (!view.commands.open && view.workspace) view.commands.open = `code ${q(view.workspace)}`
    return view
  }
}
