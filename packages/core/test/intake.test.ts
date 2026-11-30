// Intake and release: the release target the owner sees, and the base a
// release pins on the root task (scope.baseBranch + scope.baseCommit). Real
// temporary Git repositories; never the owner's own state directory.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  defaultProjectId,
  draftReleaseTarget,
  EVENT,
  intakeDocument,
  IntakeError,
  previewIntake,
  releaseDraft,
  releaseTarget,
  relinkProject,
  setupProject,
  SETTING,
  Store,
  UNCOMMITTED_NOTICE,
} from '../src/index.ts'

let dir: string
let store: Store
let config: { project: string; dbPath: string }
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
const commit = (cwd: string, msg: string) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', msg], cwd)

function makeRepo(name: string, withCommit = true): string {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  if (withCommit) commit(path, 'init')
  return realpathSync(path)
}

const PRD = `# Add a greeting

## Scope

Only hello.txt.

## Acceptance criteria

- hello.txt says hello
`

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-intake-core-')))
  store = new Store(':memory:')
  config = { project: 'default', dbPath: join(dir, 'state', 'maop.db') }
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('release target', () => {
  it('names the project, repository, base branch and committed base, and always says uncommitted work is invisible', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const head = git(['rev-parse', 'HEAD'], path)
    const t = await releaseTarget(store, 'app')
    expect(t.ok).toBe(true)
    expect(t.mode).toBe('repo')
    expect(t.project).toMatchObject({ id: 'app', name: 'App', path })
    expect(t.base).toEqual({ branch: 'main', commit: head, short: head.slice(0, 7) })
    expect(t.notice).toBe(UNCOMMITTED_NOTICE)
    expect(t.warnings).toEqual([])
    writeFileSync(join(path, 'wip.txt'), 'not committed')
    const dirty = await releaseTarget(store, 'app')
    expect(dirty.ok).toBe(true)
    expect(dirty.dirtyCount).toBe(1)
    expect(dirty.warnings.join(' ')).toMatch(/1 uncommitted change\(s\).*not be visible to agents/)
  })

  it('a project without a repository releases inline deliverables, with no base', async () => {
    store.projects.registerLegacy('default')
    const t = await releaseTarget(store, 'default')
    expect(t).toMatchObject({ ok: true, mode: 'inline', base: null, notice: null })
    expect(t.warnings[0]).toMatch(/no repository.*maop projects relink default/)
  })

  it('refuses an archived project, a missing repository, a non-repository and a repository with no commits — each with a hint', async () => {
    const gone = makeRepo('gone')
    store.projects.register({ id: 'gone', name: 'Gone', path: gone, source: 'opened' }, 'human:t')
    rmSync(gone, { recursive: true, force: true })
    const missing = await releaseTarget(store, 'gone')
    expect(missing.ok).toBe(false)
    expect(missing.problems[0]).toMatchObject({ code: 'repo-missing' })
    expect(missing.problems[0]!.hint).toMatch(/relink/)

    const plain = join(dir, 'plain')
    mkdirSync(plain)
    store.projects.register({ id: 'plain', name: 'Plain', path: realpathSync(plain), source: 'opened' }, 'human:t')
    expect((await releaseTarget(store, 'plain')).problems[0]!.code).toBe('not-a-repo')

    const empty = makeRepo('empty', false)
    store.projects.register({ id: 'empty', name: 'Empty', path: empty, source: 'opened' }, 'human:t')
    expect((await releaseTarget(store, 'empty')).problems[0]!.code).toBe('no-commits')

    const ok = makeRepo('old')
    store.projects.register({ id: 'old', name: 'Old', path: ok, source: 'opened' }, 'human:t')
    store.projects.archive('old', 'human:t')
    const archived = await releaseTarget(store, 'old')
    expect(archived.ok).toBe(false)
    expect(archived.problems[0]).toMatchObject({ code: 'archived' })
    expect(archived.problems[0]!.hint).toMatch(/unarchive/)

    const unknown = await releaseTarget(store, 'nope')
    expect(unknown.problems[0]!.code).toBe('unknown-project')
  })
})

describe('intake', () => {
  it('a release pins the base on the root task scope and records it on task.created', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const head = git(['rev-parse', 'HEAD'], path)
    const r = await intakeDocument(store, config, { text: PRD, fileName: 'prd.md', outcome: 'greeting', owner: 'human:mike', project: 'app', dispatch: true }, 'human:mike')
    expect(r.released).toBe(true)
    expect(r.task.state).toBe('tasked')
    expect(r.task.project).toBe('app')
    expect(r.task.scope).toMatchObject({ repo: path, baseBranch: 'main', baseCommit: head, notes: 'Only hello.txt.' })
    const created = store.listEvents({ taskId: r.task.id }).find((e) => e.type === EVENT.TASK_CREATED)!
    expect(created.data['release']).toEqual({ project: 'app', repo: path, baseBranch: 'main', baseCommit: head })
  })

  it('a draft records the project but pins no base; releasing it later pins the base as it is then', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const r = await intakeDocument(store, config, { text: PRD, outcome: 'greeting', owner: 'human:mike', project: 'app' }, 'human:mike')
    expect(r.task.state).toBe('intake')
    expect(r.task.project).toBe('app')
    expect(r.task.scope['baseCommit']).toBeUndefined()
    expect(r.task.scope['baseBranch']).toBeUndefined()

    commit(path, 'moved on') // the repository moves on before release
    git(['checkout', '-q', '-b', 'feature'], path)
    const later = git(['rev-parse', 'HEAD'], path)
    const pre = await draftReleaseTarget(store, r.task.id)
    expect(pre.problems).toEqual([])
    expect(pre.target.base?.commit).toBe(later)

    const { task } = await releaseDraft(store, r.task.id, 'human:mike')
    expect(task.state).toBe('tasked')
    expect(task.scope).toMatchObject({ baseBranch: 'feature', baseCommit: later, repo: path })
    const revised = store.listEvents({ taskId: task.id }).find((e) => e.type === EVENT.TASK_REVISED)!
    expect(revised.data).toMatchObject({ reason: 'released', release: { project: 'app', baseBranch: 'feature', baseCommit: later } })
  })

  it('refuses to release a draft whose repository is gone, or whose handoff has gaps; the draft stays parked', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const incomplete = await intakeDocument(store, config, { text: PRD, project: 'app' }, 'human:mike')
    await expect(releaseDraft(store, incomplete.task.id, 'human:mike')).rejects.toMatchObject({ problems: [expect.objectContaining({ code: 'gaps' })] })

    const ready = await intakeDocument(store, config, { text: PRD, outcome: 'o', owner: 'human:mike', project: 'app' }, 'human:mike')
    rmSync(path, { recursive: true, force: true })
    const err = await releaseDraft(store, ready.task.id, 'human:mike').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(IntakeError)
    expect((err as IntakeError).problems.map((p) => p.code)).toEqual(['repo-missing'])
    expect(store.getTask(ready.task.id)!.state).toBe('intake')
  })

  it('refuses to dispatch into an archived project or with gaps, and refuses any intake into an unknown project, listing the known ones', async () => {
    store.projects.registerLegacy('default')
    store.projects.register({ id: 'old', name: 'Old', path: null, source: 'created' }, 'human:t')
    store.projects.archive('old', 'human:t')
    await expect(intakeDocument(store, config, { text: PRD, outcome: 'o', owner: 'human:m', project: 'old', dispatch: true }, 'human:m')).rejects.toMatchObject({
      problems: [expect.objectContaining({ code: 'archived' })],
    })
    await expect(intakeDocument(store, config, { text: PRD, project: 'old' }, 'human:m')).rejects.toBeInstanceOf(IntakeError)
    const unknown = (await intakeDocument(store, config, { text: PRD, project: 'nope' }, 'human:m').catch((e: unknown) => e)) as IntakeError
    expect(unknown.problems[0]!.code).toBe('unknown-project')
    expect(unknown.problems[0]!.hint).toMatch(/default/)
    const gaps = (await intakeDocument(store, config, { text: PRD, dispatch: true }, 'human:m').catch((e: unknown) => e)) as IntakeError
    expect(gaps.gaps.map((g) => g.field).sort()).toEqual(['outcome', 'owner'])
    expect(store.listTasks()).toHaveLength(0)
  })

  it('the default project setting selects the project when none is named; config.project is the fallback', async () => {
    expect(defaultProjectId(store, config)).toBe('default')
    store.projects.register({ id: 'app', name: 'App', path: null, source: 'created' }, 'human:t')
    store.projects.setSetting(SETTING.DEFAULT_PROJECT, 'app', 'human:t')
    expect(defaultProjectId(store, config)).toBe('app')
    const r = await intakeDocument(store, config, { text: PRD }, 'human:m')
    expect(r.task.project).toBe('app')
    // an archived default no longer selects: intake falls back to config.project
    store.cancelTask(r.task.id, 'human:m', 'test')
    store.projects.archive('app', 'human:t')
    expect(defaultProjectId(store, config)).toBe('default')
  })

  it('previews the parsed handoff, its gaps and the target without writing anything', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const p = await previewIntake(store, config, { text: PRD, project: 'app' })
    expect(p.draft.title).toBe('Add a greeting')
    expect(p.draft.criteria.map((c) => c.text)).toEqual(['hello.txt says hello'])
    expect(p.draft.gaps.map((g) => g.field).sort()).toEqual(['outcome', 'owner'])
    expect(p.target.base?.branch).toBe('main')
    expect(store.listTasks()).toHaveLength(0)
  })
})

describe('a project relinked between save and release', () => {
  const FULL = { title: 'PRD', outcome: 'o', owner: 'human:m', acceptanceCriteria: ['c'], deliverable: 'd', scope: { notes: 'n' } }

  it('a draft saved before the relink releases against the new repository, base and path alike', async () => {
    const p1 = makeRepo('p1')
    const p2 = makeRepo('p2')
    commit(p2, 'second')
    const ctx = { registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir }
    const { project } = await setupProject(ctx, { mode: 'open', path: p1 }, 'human:m')
    const draft = store.createTask({ ...FULL, project: project.id }, 'human:m', { hold: true })
    expect(draft.scope.repo).toBe(p1)
    await relinkProject(ctx, project.id, p2, 'human:m')
    const { task } = await releaseDraft(store, draft.id, 'human:m')
    expect(task.scope.repo).toBe(p2)
    expect(task.scope['baseCommit']).toBe(git(['rev-parse', 'HEAD'], p2))
    expect(store.git.repoProject(task)?.id).toBe(project.id)
  })

  it('in-flight work recorded with the old path keeps its project (integration and publication are not lost)', async () => {
    const p1 = makeRepo('p1')
    const p2 = makeRepo('p2')
    const ctx = { registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir }
    const { project } = await setupProject(ctx, { mode: 'open', path: p1 }, 'human:m')
    const t = store.createTask({ ...FULL, project: project.id }, 'human:m')
    await relinkProject(ctx, project.id, p2, 'human:m')
    expect(store.git.repoProject(store.getTask(t.id)!)?.path).toBe(p2)
    // an explicit, unrelated repository still keeps the plain clone
    const other = makeRepo('elsewhere')
    const explicit = store.createTask({ ...FULL, project: project.id, scope: { notes: 'n', repo: other } }, 'human:m')
    expect(store.git.repoProject(explicit)).toBeNull()
    // once another registered project lives at the old path, the old path is that project's
    store.projects.register({ id: 'newcomer', name: 'Newcomer', path: p1, source: 'opened' }, 'human:m')
    expect(store.git.repoProject(store.getTask(t.id)!)).toBeNull()
  })
})
