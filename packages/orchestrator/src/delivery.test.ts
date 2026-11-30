// Project code delivery end to end (milestone "real project work", phase 2):
// mock runner, real temporary Git repositories, the real Worker, Orchestrator
// and delivery loop. A PRD released into a project produces related code
// changes on their own branches, an integrated commit verified independently,
// and a published local branch maop/... in the project repo — without touching
// the owner's working tree or current branch.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, setupProject, Store, type MaopConfig, type Project, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { Worker } from '@maop/harness'
import { Orchestrator } from './orchestrator.ts'
import { ProgressContext } from './progress.ts'
import { createApp } from './api.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let dir: string
let config: MaopConfig
let store: Store
let catalog: Catalog
let orch: Orchestrator
let workers: Worker[]

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-delivery-')))
  config = { ...MaopConfigSchema.parse({}), root: dir, workspacesDir: join(dir, 'ws'), catalogDir: join(dir, 'catalog'), dbPath: ':memory:' }
  scaffoldDefaultCatalog(config.catalogDir)
  catalog = loadCatalog(config.catalogDir)
  store = new Store(':memory:')
})
afterEach(async () => {
  await orch?.delivery.idle()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** An existing repo with history, a checked-out main, and uncommitted work of the owner's. */
function ownersRepo(): string {
  const repo = join(dir, 'owner-repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), '# app\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'initial')
  writeFileSync(join(repo, 'README.md'), '# app\n\nwork in progress by the owner\n') // dirty, uncommitted
  writeFileSync(join(repo, 'notes.txt'), 'untracked owner notes\n')
  return realpathSync(repo)
}

async function start(mode: 'open' | 'create', path: string): Promise<Project> {
  const { project } = await setupProject({ registry: store.projects, workspacesDir: config.workspacesDir, cwd: dir }, { mode, path }, 'human:mike')
  config = { ...config, project: project.id }
  orch = new Orchestrator({ config, store, catalog })
  workers = [
    new Worker({ config, store, catalog, roles: ['planner', 'implementer'], runner: 'mock', id: 'impl' }),
    new Worker({ config, store, catalog, roles: ['verifier'], runner: 'mock', id: 'verif' }),
  ]
  return project
}

const child = (key: string, title: string, mock: unknown, dependsOn: string[] = []) => ({
  key,
  kind: 'task',
  title,
  role: 'implementer',
  outcome: `${title}, committed on the task branch`,
  owner: 'human:mike',
  acceptanceCriteria: [`${title} is in the code`],
  deliverable: 'A commit on the task branch',
  scope: { notes: 'src/ only', mock: { commit: mock } },
  dependsOn,
})

function releasePrd(project: Project, title: string, children: unknown[], size: 'flat' | 'oversized' = 'flat'): Task {
  return store.createTask(
    {
      project: project.id,
      title,
      outcome: 'The greeting feature exists and is verified',
      owner: 'human:mike',
      acceptanceCriteria: ['greet and farewell both work'],
      deliverable: 'An integrated, verified commit',
      scope: {
        notes: 'the app repo',
        mock: { plan: { status: 'delivered', plan: { assessment: { size, rationale: 'two related code changes' }, parent: { mode: 'assemble' }, children } } },
      },
    },
    'human:mike'
  )
}

const TWO_RELATED = [
  child('greet', 'Add the greet module', { files: { 'src/greet.js': 'export const greet = (n) => `Hello, ${n}`\n' }, message: 'Add greet' }),
  child(
    'farewell',
    'Extend greet with farewell',
    { append: { 'src/greet.js': 'export const farewell = (n) => `Goodbye, ${n}`\n' }, files: { 'src/index.js': "export * from './greet.js'\n" }, message: 'Add farewell' },
    ['greet']
  ),
]

/** Run orchestrator, delivery loop and workers until `done` (backoffs cleared so retries are immediate). */
async function drive(done: () => boolean, max = 60): Promise<void> {
  for (let i = 0; i < max && !done(); i++) {
    orch.tick()
    await orch.delivery.tick()
    store.db.prepare(`UPDATE tasks SET run_after = NULL`).run()
    for (const w of workers) await w.tick()
  }
  orch.tick()
  await orch.delivery.tick()
}

const state = (id: string) => store.getTask(id)!.state
const kids = (root: Task) => store.listTasks({ parentId: root.id }).sort((a, b) => a.createdAt.localeCompare(b.createdAt))

async function expectDelivered(root: Task, project: Project) {
  const view = await orch.delivery.result(root.id, { diff: true })
  expect(view.status).toBe('published')
  const repo = project.path!
  const branch = view.published!.branch
  expect(branch).toMatch(/^maop\/greeting-feature-[0-9a-f]{6}$/)
  // the integrated commit contains both changes, the dependent one built on its prerequisite
  const greet = git(repo, 'show', `${branch}:src/greet.js`)
  expect(greet).toContain('export const greet')
  expect(greet).toContain('export const farewell')
  expect(git(repo, 'show', `${branch}:src/index.js`)).toContain("export * from './greet.js'")
  const [a, b] = kids(root)
  const ca = store.git.verifiedDelivery(a!.id)!.delivery.artifact
  const cb = store.git.verifiedDelivery(b!.id)!.delivery.artifact
  expect(ca.branch).toBe(`task/${a!.id}`)
  expect(git(repo, 'merge-base', '--is-ancestor', ca.commit!, cb.commit!)).toBe('') // exit 0: B started from A's verified commit
  // the root's delivery is the integrated commit, independently verified at exactly that commit
  const rootDelivery = store.git.verifiedDelivery(root.id)!
  expect(rootDelivery.delivery.artifact.kind).toBe('git')
  expect(rootDelivery.delivery.createdBy).toBe('maop:assembler')
  expect(rootDelivery.delivery.artifact.links!.map((l) => l.taskId)).toEqual([a!.id, b!.id])
  expect(rootDelivery.verification.subject!.commit).toBe(view.commit)
  expect(rootDelivery.verification.createdBy).toBe('agent:verif')
  expect(git(repo, 'rev-parse', branch)).toBe(view.commit)
  expect(view.diff!.files.map((f) => f.path).sort()).toEqual(['src/greet.js', 'src/index.js'])
  expect(view.diff!.diff).toContain('+export const farewell')
  expect(view.commands.switch).toBe(`git -C ${repo} switch ${branch}`)
  expect(view.commands.diff).toBe(`git -C ${repo} diff ${view.base!.commit.slice(0, 12)}..${branch}`)
  expect(store.listEvents({ taskId: root.id, limit: 1000 }).some((e) => e.type === 'result.published' && e.data['branch'] === branch)).toBe(true)
  return view
}

describe('one PRD, two related code changes, one verified integrated result', () => {
  it('integrates, verifies and publishes maop/… without touching the owner’s checkout', async () => {
    const repo = ownersRepo()
    const project = await start('open', repo)
    const before = { head: git(repo, 'rev-parse', 'HEAD'), branch: git(repo, 'symbolic-ref', '--short', 'HEAD'), status: git(repo, 'status', '--porcelain') }
    const root = releasePrd(project, 'Greeting feature', TWO_RELATED)
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')

    expect(state(root.id)).toBe('done')
    const view = await expectDelivered(root, project)
    // the base was the committed HEAD (recorded on the root); uncommitted work never reached the agents
    expect(view.base).toEqual({ branch: 'main', commit: before.head })
    expect(git(repo, 'show', `${view.published!.branch}:README.md`)).toBe('# app')
    // the owner's working tree, index and current branch are exactly as they were
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe(before.branch)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before.head)
    expect(git(repo, 'status', '--porcelain')).toBe(before.status)
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toContain('work in progress by the owner')
    expect(existsSync(join(repo, 'src'))).toBe(false)
    // nothing but the published branch was added to the owner's repo
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').sort()).toEqual(['refs/heads/main', `refs/heads/${view.published!.branch}`])
  })

  it('works the same from a newly created project', async () => {
    const project = await start('create', join(dir, 'brand-new'))
    const root = releasePrd(project, 'Greeting feature', TWO_RELATED)
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const view = await expectDelivered(root, project)
    expect(view.base!.branch).toBe('main')
    expect(git(project.path!, 'rev-list', '--count', view.base!.commit)).toBe('1') // the initial empty commit
    expect(git(project.path!, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(git(project.path!, 'status', '--porcelain')).toBe('')
  })

  it('a single-task PRD publishes its own verified commit', async () => {
    const project = await start('create', join(dir, 'solo'))
    const root = store.createTask(
      {
        project: project.id,
        title: 'Solo change',
        outcome: 'one file',
        owner: 'human:mike',
        role: 'implementer',
        acceptanceCriteria: ['the file exists'],
        deliverable: 'A commit',
        scope: { notes: 'root only', mock: { commit: { files: { 'solo.txt': 'solo\n' } } } },
      },
      'human:mike'
    )
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const view = await orch.delivery.result(root.id)
    expect(view.status).toBe('published')
    expect(view.published!.branch).toMatch(/^maop\/solo-change-/)
    expect(git(project.path!, 'show', `${view.published!.branch}:solo.txt`)).toBe('solo')
    expect(view.hubBranch).toBe(`task/${root.id}`)

    // a process that died mid-publication left the action in flight: the next
    // process reconciles it against the repository instead of repeating it
    const action = store.git.publication(root.id, view.commit!)!
    git(project.path!, 'branch', '-D', view.published!.branch)
    store.db.prepare(`UPDATE external_actions SET status = 'in_flight', updated_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', action.id)
    const { ProjectDelivery } = await import('./delivery.ts')
    await new ProjectDelivery({ store, config, log: () => {} }).tick()
    const after = store.git.publication(root.id, view.commit!)!
    expect([after.id, after.status, (after.result as { reconciled?: boolean }).reconciled]).toEqual([action.id, 'succeeded', true])
    expect(git(project.path!, 'rev-parse', view.published!.branch)).toBe(view.commit)
  })

  it('a second process (maop result) never re-runs an action another live process has in flight', async () => {
    const project = await start('create', join(dir, 'two-procs'))
    const root = store.createTask(
      {
        project: project.id,
        title: 'Solo change',
        outcome: 'one file',
        owner: 'human:mike',
        role: 'implementer',
        acceptanceCriteria: ['the file exists'],
        deliverable: 'A commit',
        scope: { notes: 'root only', mock: { commit: { files: { 'solo.txt': 'solo\n' } } } },
      },
      'human:mike'
    )
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const commit = store.git.rootResult(root.id)!.commit
    const action = store.git.publication(root.id, commit)!
    const branch = (action.result as { branch: string }).branch
    // the orchestrator is (still) publishing: in flight, updated a moment ago
    git(project.path!, 'branch', '-D', branch)
    store.db.prepare(`UPDATE external_actions SET status = 'in_flight', result = NULL, updated_at = ? WHERE id = ?`).run(new Date().toISOString(), action.id)
    const { ProjectDelivery } = await import('./delivery.ts')
    await new ProjectDelivery({ store, config, log: () => {} }).tick() // a fresh process, e.g. the CLI
    expect(store.git.publication(root.id, commit)!.status).toBe('in_flight')
    expect(git(project.path!, 'branch', '--list', branch)).toBe('') // not re-run
    // the live process finishes: its outcome stands, and a late failure from anyone cannot replace it
    expect(store.resolveExternalAction(action.id, 'succeeded', { branch, commit })).toBe(true)
    expect(store.resolveExternalAction(action.id, 'failed', { error: 'late' })).toBe(false)
    expect(store.git.publication(root.id, commit)!.status).toBe('succeeded')
  })
})

describe('a sub-parent that depends on a sibling code task', () => {
  const textKid = (key: string) => ({
    key,
    kind: 'task',
    title: `Doc ${key}`,
    role: 'implementer',
    outcome: `doc ${key}`,
    owner: 'human:mike',
    acceptanceCriteria: [`${key} written`],
    deliverable: 'text',
    scope: { notes: 'docs' },
  })
  const brief = (key: string, title: string, children: unknown[], dependsOn: string[]) => ({
    key,
    kind: 'brief',
    title,
    outcome: `${title} done`,
    owner: 'human:mike',
    acceptanceCriteria: [`${title} done`],
    deliverable: 'the sub-results',
    dependsOn,
    scope: { notes: 'sub', mock: { plan: { status: 'delivered', plan: { assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'assemble' }, children } } } },
  })
  const api = child('api', 'API code', { files: { 'src/api.js': 'export const api = 1\n' } })

  it('with text-only children is text-assembled instead of stuck in tasked (needsIntegration counts only children)', async () => {
    const project = await start('create', join(dir, 'text-sub'))
    const root = releasePrd(project, 'Greeting feature', [api, brief('docs', 'Docs', [textKid('a'), textKid('b')], ['api'])], 'oversized')
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded', 80)
    const docs = kids(root).find((k) => k.planKey === 'docs')!
    expect(state(docs.id)).toBe('done')
    expect(store.git.needsIntegration(store.getTask(docs.id)!)).toBe(false)
    expect(store.git.verifiedDelivery(docs.id)!.delivery.artifact.kind).toBe('text')
    expect(state(root.id)).toBe('done')
  })

  it('a PRD in a repository project that delivered only text finishes as no-code, not pending forever', async () => {
    const project = await start('create', join(dir, 'text-only'))
    const root = releasePrd(project, 'Greeting feature', [textKid('a'), textKid('b')])
    await drive(() => state(root.id) === 'done')
    const view = await orch.delivery.result(root.id)
    expect(view.status).toBe('no-code')
    expect(view.message).toBe('This PRD finished with an inline result; it made no code changes (see Results above).')
    expect(view.commands.merge).toBeNull()
  })

  it("sub-tasks receive the commit their parent depends on (ancestors' non-child deps are handed down)", async () => {
    const project = await start('create', join(dir, 'code-sub'))
    const root = releasePrd(project, 'Greeting feature', [
      api,
      brief('ext', 'Extend the API', [child('use', 'Use the API', { files: { 'src/use.js': "import './api.js'\n" } })], ['api']),
    ], 'oversized')
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded', 80)
    const apiTask = kids(root).find((k) => k.planKey === 'api')!
    const ext = kids(root).find((k) => k.planKey === 'ext')!
    const use = store.listTasks({ parentId: ext.id })[0]!
    expect(store.git.prerequisiteCommits(use).map((p) => p.taskId)).toEqual([apiTask.id])
    const apiCommit = store.git.verifiedDelivery(apiTask.id)!.delivery.artifact.commit!
    const useCommit = store.git.verifiedDelivery(use.id)!.delivery.artifact.commit!
    expect(git(project.path!, 'merge-base', '--is-ancestor', apiCommit, useCommit)).toBe('') // exit 0: built on the API
    expect(state(root.id)).toBe('done')
  })
})

describe('a merge conflict keeps the parent open and asks the owner', () => {
  const CONFLICTING = [
    child('red', 'Make the banner red', { files: { 'src/banner.js': "export const color = 'red'\n" } }),
    child('blue', 'Make the banner blue', { files: { 'src/banner.js': "export const color = 'blue'\n" } }),
  ]

  it('names the children and files, lands in Needs you, and approving retries the integration', async () => {
    const project = await start('create', join(dir, 'conflicted'))
    const root = releasePrd(project, 'Banner', CONFLICTING)
    await drive(() => state(root.id) === 'blocked')

    const parent = store.getTask(root.id)!
    expect(parent.state).toBe('blocked') // open, not failed
    expect(parent.blockedReason).toMatch(/^Integration conflict: the verified work of 'Make the banner red' and 'Make the banner blue' conflicts in src\/banner\.js/)
    for (const k of kids(root)) expect(state(k.id)).toBe('done')
    const needs = new ProgressContext(store, config).needsYou(root.id)
    expect(needs).toHaveLength(1)
    expect(needs[0]).toMatchObject({ kind: 'decision', title: "Integration conflict in 'Banner'", task: { id: root.id } })
    expect(needs[0]!.description).toContain('src/banner.js')
    const explained = new ProgressContext(store, config).explain(parent)
    expect(explained.kind).toBe('owner')
    const view = await orch.delivery.result(root.id)
    expect(view.status).toBe('conflict')
    expect(view.conflict!.children.map((c) => c.title)).toEqual(['Make the banner red', 'Make the banner blue'])
    expect(view.conflict!.files).toEqual(['src/banner.js'])
    // nothing was published, the owner's repo has no new branch
    expect(git(project.path!, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main')
    // a second pass never integrates or asks twice
    await orch.delivery.tick()
    expect(store.listDecisions({ taskId: root.id })).toHaveLength(1)

    // approving the decision re-attempts the integration (it conflicts again: a new question)
    store.resolveDecision(needs[0]!.id, 'approved', 'human:mike')
    await orch.delivery.tick()
    expect(store.listEvents({ taskId: root.id, limit: 1000 }).filter((e) => e.type === 'integration.conflict')).toHaveLength(2)
    expect(state(root.id)).toBe('blocked')
    // the lifecycle edges of state-machine.md #12g / #12h, by the integrator, with their reasons
    const moves = store
      .listEvents({ taskId: root.id, limit: 1000 })
      .filter((e) => e.type === 'task.state' && e.actor === 'maop:integrator')
      .map((e) => `${(e.data['from'] as string[] | string | undefined)?.toString()}→${e.data['to'] as string}:${e.data['reason'] as string}`)
    expect(moves).toEqual(['tasked→blocked:integration_conflict', 'blocked→tasked:integration_retry', 'tasked→blocked:integration_conflict'])
    expect(store.listDecisions({ taskId: root.id, status: 'pending' })).toHaveLength(1)

    // replanning moves the parent on: the open question is withdrawn from Needs you
    expect(store.requestReplan(root.id, 'human:mike', 'split the banner work')).not.toBeNull()
    await orch.delivery.tick()
    expect(store.listDecisions({ taskId: root.id, status: 'pending' })).toHaveLength(0)
  })

  it('the owner reworks one child on top of the other: the replacement starts from its verified commit and the parent integrates it', async () => {
    const project = await start('create', join(dir, 'rework'))
    const root = releasePrd(project, 'Banner', CONFLICTING)
    await drive(() => state(root.id) === 'blocked')
    const [red, blue] = kids(root)
    // the guidance names commands that work: children are done, so rework (not revise)
    const reason = store.getTask(root.id)!.blockedReason!
    expect(reason).toContain(`maop task rework ${red!.id} or maop task rework ${blue!.id}`)
    expect(reason).toContain(`maop task replan ${root.id} --reason`)
    expect(reason).not.toContain('task revise')
    const needs = new ProgressContext(store, config).needsYou(root.id)
    expect(needs[0]!.description).toContain(`maop task rework ${blue!.id}`)
    const view = await orch.delivery.result(root.id)
    expect(view.conflict!.commands).toEqual([`maop task rework ${red!.id}`, `maop task rework ${blue!.id}`, `maop task replan ${root.id} --reason "split the conflicting work"`])

    const app = createApp({ config, store, catalog, delivery: orch.delivery })
    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post(`/api/tasks/${blue!.id}/rework`, { by: 'human:other' })).status).toBe(403)
    expect((await post(`/api/tasks/${root.id}/rework`, { by: 'human:mike' })).status).toBe(409) // not a conflicting child
    const res = await post(`/api/tasks/${blue!.id}/rework`, { by: 'human:mike' })
    expect(res.status).toBe(200)
    const out = (await res.json()) as { replacement: Task; superseded: Task; parent: Task }
    expect(out.superseded).toMatchObject({ id: blue!.id, state: 'superseded', supersededBy: out.replacement.id })
    expect(out.replacement).toMatchObject({ title: blue!.title, parentId: root.id, planKey: 'blue' })
    expect(out.replacement.deps).toContain(red!.id)
    expect(out.replacement.scope.notes).toMatch(/Rework after an integration conflict: .*'Make the banner red'.* in src\/banner\.js/)
    expect(out.parent.state).toBe('tasked')
    expect(store.getTask(root.id)!.deps).toEqual([red!.id, out.replacement.id])
    expect(store.listDecisions({ taskId: root.id, status: 'pending' })).toHaveLength(0) // the question is withdrawn

    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const redCommit = store.git.verifiedDelivery(red!.id)!.delivery.artifact.commit!
    const newCommit = store.git.verifiedDelivery(out.replacement.id)!.delivery.artifact.commit!
    expect(git(project.path!, 'merge-base', '--is-ancestor', redCommit, newCommit)).toBe('') // started from red's verified commit
    const done = await orch.delivery.result(root.id)
    expect(done.status).toBe('published')
    expect(git(project.path!, 'show', `${done.published!.branch}:src/banner.js`)).toBe("export const color = 'blue'")
    expect(store.getTask(root.id)!.state).toBe('done')
  })

  it('a dependent task whose prerequisites conflict is blocked naming them, before its agent runs', async () => {
    const project = await start('create', join(dir, 'prereq'))
    const root = releasePrd(project, 'Banner', [
      ...CONFLICTING,
      child('final', 'Use the banner', { files: { 'src/use.js': "import './banner.js'\n" } }, ['red', 'blue']),
    ])
    const final = () => kids(root).find((k) => k.planKey === 'final')
    await drive(() => final() !== undefined && state(final()!.id) === 'blocked')
    const f = final()!
    expect(f.state).toBe('blocked')
    expect(store.getTask(f.id)!.blockedReason).toMatch(/^Prerequisite conflict: the verified commits of 'Make the banner red' \(t_\w+\), 'Make the banner blue' \(t_\w+\) conflict in src\/banner\.js/)
    expect(store.listDeliveries(f.id)).toHaveLength(0)
  })
})

describe('a failed publication', () => {
  it('is retried with backoff, shows why in the result view, and the owner can retry it now', async () => {
    const project = await start('create', join(dir, 'pub-fail'))
    const root = store.createTask(
      {
        project: project.id,
        title: 'Solo change',
        outcome: 'one file',
        owner: 'human:mike',
        role: 'implementer',
        acceptanceCriteria: ['the file exists'],
        deliverable: 'A commit',
        scope: { notes: 'root only', mock: { commit: { files: { 'solo.txt': 'solo\n' } } } },
      },
      'human:mike'
    )
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const commit = store.git.rootResult(root.id)!.commit
    const first = store.git.publication(root.id, commit)!
    const branch = (first.result as { branch: string }).branch
    // pretend the first attempt failed just now (and its branch never appeared)
    git(project.path!, 'branch', '-D', branch)
    store.db.prepare(`UPDATE external_actions SET status = 'failed', result = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify({ error: 'disk full' }), new Date().toISOString(), first.id)

    let view = await orch.delivery.result(root.id)
    expect(view.status).toBe('verified')
    expect(view.message).toMatch(/publishing to .* failed \(attempt 1\): disk full\. MAOP retries automatically at .*; retry now with maop result t_\w+ publish\./)
    expect(view.publication).toMatchObject({ status: 'failed', attempts: 1, error: 'disk full' })
    expect(view.commands.publish).toBe(`maop result ${root.id} publish`)

    // not yet due: nothing is enqueued, merge/push explain the failure
    await orch.delivery.tick()
    expect(store.git.publishAttempts(root.id, commit)).toHaveLength(1)
    await expect(orch.delivery.request(root.id, 'merge', 'human:mike')).rejects.toThrow(/failed \(disk full\); retry it first: maop result .* publish/)

    // the backoff elapsed: the next pass publishes under #2
    store.db.prepare(`UPDATE external_actions SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() - 61_000).toISOString(), first.id)
    await orch.delivery.tick()
    const second = store.git.publication(root.id, commit)!
    expect([second.idempotencyKey, second.status]).toEqual([`publish:${root.id}:${commit}#2`, 'succeeded'])
    expect(git(project.path!, 'rev-parse', branch)).toBe(commit)
    expect((await orch.delivery.result(root.id)).status).toBe('published')

    // the owner's retry after another failure: right away, through the API
    git(project.path!, 'branch', '-D', branch)
    store.db.prepare(`UPDATE external_actions SET status = 'failed', result = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify({ error: 'again' }), new Date().toISOString(), second.id)
    const app = createApp({ config, store, catalog, delivery: orch.delivery })
    const res = await app.request(`/api/prds/${root.id}/result/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ by: 'human:mike' }) })
    const body = (await res.json()) as Record<string, any>
    expect(res.status).toBe(200)
    expect([body.action.idempotencyKey, body.action.status, body.reused]).toEqual([`publish:${root.id}:${commit}#3`, 'succeeded', false])
    expect(body.result.status).toBe('published')
    // asking again once published is the same publication
    view = await orch.delivery.result(root.id)
    const again = await orch.delivery.retryPublish(root.id, 'human:mike')
    expect([again.reused, again.action.id]).toEqual([true, body.action.id])
  })
})

describe('explicit result actions', () => {
  it('merge refuses a dirty checkout, then fast-forwards a clean one; push explains a missing remote, then pushes', async () => {
    const repo = ownersRepo()
    const project = await start('open', repo)
    const root = releasePrd(project, 'Greeting feature', TWO_RELATED)
    await drive(() => state(root.id) === 'done' && store.git.publication(root.id, store.git.rootResult(root.id)?.commit ?? '')?.status === 'succeeded')
    const app = createApp({ config, store, catalog, delivery: orch.delivery })
    const post = async (path: string, body: unknown) => {
      const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, body: (await res.json()) as Record<string, any> }
    }

    // nothing is merged or pushed automatically
    expect(git(repo, 'rev-parse', 'main')).not.toBe(store.git.rootResult(root.id)!.commit)

    const dirty = await post(`/api/prds/${root.id}/result/merge`, { by: 'human:mike' })
    expect(dirty.status).toBe(200)
    expect(dirty.body.action.status).toBe('failed')
    expect(dirty.body.action.result.refused).toMatch(/main is checked out in .* with 1 uncommitted change \(README\.md\)/)
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toContain('work in progress by the owner')
    const decision = store.getDecision(dirty.body.action.decisionId)!
    expect(decision).toMatchObject({ kind: 'external_action', status: 'approved', decidedBy: 'human:mike' })

    git(repo, 'checkout', '--', 'README.md') // the owner commits or discards; untracked notes stay
    const merged = await post(`/api/prds/${root.id}/result/merge`, { by: 'human:mike' })
    expect(merged.body.action.status).toBe('succeeded')
    expect(merged.body.action.result.fastForward).toBe(true)
    const commit = store.git.rootResult(root.id)!.commit
    expect(git(repo, 'rev-parse', 'main')).toBe(commit)
    expect(readFileSync(join(repo, 'src/greet.js'), 'utf8')).toContain('farewell') // the checkout moved with it
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('untracked owner notes\n')
    // asking again is the same action, not a second merge
    const again = await post(`/api/prds/${root.id}/result/merge`, { by: 'human:mike' })
    expect([again.body.reused, again.body.action.id]).toEqual([true, merged.body.action.id])

    const noRemote = await post(`/api/prds/${root.id}/result/push`, { by: 'human:mike' })
    expect(noRemote.status).toBe(409)
    expect(noRemote.body.error).toMatch(/has no remote to push to\. Add one first: maop result .* remote add origin <url>/)

    const bare = join(dir, 'remote.git')
    git(dir, 'init', '-q', '--bare', bare)
    const added = await post(`/api/prds/${root.id}/result/remote`, { by: 'human:mike', name: 'origin', url: bare })
    expect(added.body.action.status).toBe('succeeded')
    const pushed = await post(`/api/prds/${root.id}/result/push`, { by: 'human:mike' })
    expect(pushed.body.action.status).toBe('succeeded')
    const branch = pushed.body.result.published.branch as string
    expect(git(bare, 'rev-parse', `refs/heads/${branch}`)).toBe(commit)
    expect(git(bare, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${branch}`) // only the result branch

    const res = await app.request(`/api/prds/${root.id}/result?diff=1`)
    const view = (await res.json()) as Record<string, any>
    // done is done: merge and push are no longer offered, and the view says what happened
    expect(view.merged).toMatchObject({ into: 'main', commit, fastForward: true })
    expect(view.pushed).toEqual([expect.objectContaining({ remote: 'origin', branch })])
    expect([view.commands.merge, view.commands.push]).toEqual([null, null])
    expect(view.message).toContain(`Merged into main at ${commit.slice(0, 12)} (fast-forward).`)
    expect(view.actions.map((a: { kind: string; status: string }) => `${a.kind}:${a.status}`)).toEqual([
      'maop.publish:succeeded',
      'maop.merge:failed',
      'maop.merge:succeeded',
      'maop.remote:succeeded',
      'maop.push:succeeded',
    ])
  })
})
