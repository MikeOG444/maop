// Project administration shared by the CLI and the API: describe (health),
// relink (same checks as open), default project, Projects folder.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  describeProject,
  describeProjects,
  previewRelink,
  ProjectOpError,
  projectsFolder,
  relinkProject,
  setDefaultProject,
  setProjectsFolder,
  SETTING,
  Store,
} from '../src/index.ts'

let dir: string
let store: Store
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(name: string): string {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], path)
  return realpathSync(path)
}
const ctx = () => ({ registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-ops-')))
  store = new Store(':memory:')
  store.projects.registerLegacy('default')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('describe', () => {
  it('reports branch@head, uncommitted changes, unfinished work, the default mark, and a moved repository', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    writeFileSync(join(path, 'wip'), 'x')
    store.createTask({ title: 't', project: 'app' })
    store.projects.setSetting(SETTING.DEFAULT_PROJECT, 'app', 'human:t')
    const v = await describeProject(store.projects, store.projects.get('app')!)
    expect(v).toMatchObject({ health: 'ok', isDefault: true, unfinished: 1 })
    expect(v.repo).toMatchObject({ branch: 'main', dirtyCount: 1, hasCommits: true })
    expect(v.repo!.short).toHaveLength(7)

    renameSync(path, join(dir, 'moved'))
    const gone = await describeProject(store.projects, store.projects.get('app')!)
    expect(gone.health).toBe('missing')
    expect(gone.healthMessage).toMatch(/Repository not found.*relink/)

    const legacy = (await describeProjects(store.projects)).find((p) => p.id === 'default')!
    expect(legacy).toMatchObject({ health: 'no-repo', repo: null, path: null })
  })
})

describe('relink', () => {
  it('gives the legacy default project a repository, with the open checks; history stays on the same id', async () => {
    const t = store.createTask({ title: 'old work', project: 'default' })
    const path = makeRepo('repo')
    git(['remote', 'add', 'origin', 'https://example.test/acme/repo.git'], path)
    const pre = await previewRelink(ctx(), 'default', path)
    expect(pre).toMatchObject({ ok: true, path })
    expect(pre.actions[0]).toMatch(/Give project "default" the repository/)
    const { project } = await relinkProject(ctx(), 'default', path, 'human:t')
    expect(project).toMatchObject({ id: 'default', path, remoteUrl: 'https://example.test/acme/repo.git' })
    expect(store.listTasks({ project: 'default' }).map((x) => x.id)).toEqual([t.id])
  })

  it('fixes a moved repository; refuses a non-repository, a missing path and another project’s repository', async () => {
    const path = makeRepo('app')
    store.projects.register({ id: 'app', name: 'App', path, source: 'opened' }, 'human:t')
    const other = makeRepo('other')
    store.projects.register({ id: 'other', name: 'Other', path: other, source: 'opened' }, 'human:t')
    renameSync(path, join(dir, 'app-moved'))
    const moved = realpathSync(join(dir, 'app-moved'))
    expect((await relinkProject(ctx(), 'app', moved, 'human:t')).project.path).toBe(moved)

    mkdirSync(join(dir, 'plain'))
    expect((await previewRelink(ctx(), 'app', join(dir, 'plain'))).problems[0]!.code).toBe('not-a-repo')
    expect((await previewRelink(ctx(), 'app', join(dir, 'nowhere'))).problems[0]!.code).toBe('path-not-found')
    const taken = await previewRelink(ctx(), 'app', other)
    expect(taken.ok).toBe(false)
    expect(taken.problems[0]!.message).toMatch(/already project "Other"/)
    await expect(relinkProject(ctx(), 'app', other, 'human:t')).rejects.toBeInstanceOf(ProjectOpError)
    expect(store.projects.get('app')!.path).toBe(moved)
  })
})

describe('settings', () => {
  it('sets and clears the default project; refuses unknown and archived ones', () => {
    store.projects.register({ id: 'app', name: 'App', path: null, source: 'created' }, 'human:t')
    setDefaultProject(store.projects, 'app', 'human:t')
    expect(store.projects.getSetting(SETTING.DEFAULT_PROJECT)).toBe('app')
    expect(() => setDefaultProject(store.projects, 'nope', 'human:t')).toThrow(/unknown project/)
    store.projects.register({ id: 'old', name: 'Old', path: null, source: 'created' }, 'human:t')
    store.projects.archive('old', 'human:t')
    expect(() => setDefaultProject(store.projects, 'old', 'human:t')).toThrow(/archived/)
    setDefaultProject(store.projects, null, 'human:t')
    expect(store.projects.getSetting(SETTING.DEFAULT_PROJECT)).toBeNull()
  })

  it('sets the Projects folder (absolute, created later), refuses a file, and clears it', () => {
    const res = setProjectsFolder(store.projects, 'Projects', 'human:t', dir)
    expect(res.path).toBe(join(dir, 'Projects'))
    expect(res.warnings[0]).toMatch(/does not exist yet/)
    expect(projectsFolder(store.projects)).toBe(join(dir, 'Projects'))
    writeFileSync(join(dir, 'afile'), 'x')
    expect(() => setProjectsFolder(store.projects, join(dir, 'afile'), 'human:t')).toThrow(/is a file/)
    setProjectsFolder(store.projects, null, 'human:t')
    expect(projectsFolder(store.projects)).toBeNull()
  })
})
