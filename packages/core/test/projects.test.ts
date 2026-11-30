import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectSetupError, SETTING, Store, previewProjectSetup, repoNameFromUrl, setupProject, slugify, checkCloneUrl } from '../src/index.ts'

let dir: string
let store: Store
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()

function makeRepo(path: string, commit = true): string {
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  if (commit) git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], path)
  return realpathSync(path)
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-projects-')))
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('registry', () => {
  it('registers every project already used by tasks, with history intact', () => {
    const file = join(dir, 'm.db')
    const s1 = new Store(file)
    s1.db.prepare(`DELETE FROM projects`).run() // simulate a v4 database: tasks but no registry
    s1.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'default' })
    s1.db.prepare(`DELETE FROM projects`).run()
    s1.close()
    const s2 = new Store(file)
    const p = s2.projects.get('default')!
    expect(p).toMatchObject({ id: 'default', path: null, source: 'legacy', status: 'active' })
    expect(s2.listTasks({ project: 'default' })).toHaveLength(1)
    s2.close()
  })

  it('a task naming an unregistered project registers it', () => {
    store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'side' })
    expect(store.projects.get('side')?.source).toBe('legacy')
  })

  it('a task in a repo project works in that repo unless its scope names another', () => {
    const repo = makeRepo(join(dir, 'r'))
    store.projects.register({ id: 'r', name: 'r', path: repo, source: 'opened' }, 'human:a')
    expect(store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'r' }).scope.repo).toBe(repo)
    expect(store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'r', scope: { repo: '/else' } }).scope.repo).toBe('/else')
  })

  it('archive is refused while tasks are unfinished, and is reversible', () => {
    const t = store.createTask({ title: 't', outcome: 'o', owner: 'human:a', project: 'p' })
    expect(() => store.projects.archive('p', 'human:a')).toThrow(/unfinished/)
    store.cancelTask(t.id, 'human:a', 'x')
    expect(store.projects.archive('p', 'human:a').status).toBe('archived')
    expect(store.projects.list().map((p) => p.id)).not.toContain('p')
    expect(store.projects.list({ includeArchived: true }).map((p) => p.id)).toContain('p')
    expect(store.projects.unarchive('p', 'human:a').status).toBe('active')
  })

  it('ids are unique slugs; paths are unique', () => {
    expect(slugify('My Cool App!')).toBe('my-cool-app')
    store.projects.register({ id: 'a', name: 'a', path: '/x', source: 'opened' }, 'h')
    expect(store.projects.freeId('A')).toBe('a-2')
    expect(() => store.projects.register({ id: 'b', name: 'b', path: '/x', source: 'opened' }, 'h')).toThrow(/already registered/)
  })

  it('settings round-trip', () => {
    store.projects.setSetting(SETTING.PROJECTS_FOLDER, '/p', 'h')
    expect(store.projects.getSetting(SETTING.PROJECTS_FOLDER)).toBe('/p')
    store.projects.setSetting(SETTING.PROJECTS_FOLDER, null, 'h')
    expect(store.projects.getSetting(SETTING.PROJECTS_FOLDER)).toBeNull()
  })
})

describe('setup rules', () => {
  const ctx = () => ({ registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir })

  it('url helpers', () => {
    expect(repoNameFromUrl('https://github.com/acme/widget.git')).toBe('widget')
    expect(repoNameFromUrl('git@github.com:acme/widget')).toBe('widget')
    expect(checkCloneUrl('--upload-pack=x')).toMatch(/cannot start/)
    expect(checkCloneUrl('https://x/y')).toBeNull()
  })

  it('opens an existing repo in place and is idempotent', async () => {
    const repo = makeRepo(join(dir, 'app'))
    writeFileSync(join(repo, 'dirty.txt'), 'x')
    const pv = await previewProjectSetup(ctx(), { mode: 'open', path: repo })
    expect(pv).toMatchObject({ ok: true, id: 'app', path: repo })
    expect(pv.warnings.join(' ')).toMatch(/uncommitted/)
    const { project, created } = await setupProject(ctx(), { mode: 'open', path: repo }, 'h')
    expect(created).toBe(true)
    expect(project).toMatchObject({ source: 'opened', path: repo })
    const again = await setupProject(ctx(), { mode: 'open', path: repo }, 'h')
    expect(again.created).toBe(false)
    expect(again.project.id).toBe('app')
  })

  it('refuses a non-repo, a subdirectory, and a missing path for open', async () => {
    mkdirSync(join(dir, 'plain'))
    expect((await previewProjectSetup(ctx(), { mode: 'open', path: join(dir, 'plain') })).problems[0]!.code).toBe('not-a-repo')
    const repo = makeRepo(join(dir, 'app'))
    mkdirSync(join(repo, 'sub'))
    expect((await previewProjectSetup(ctx(), { mode: 'open', path: join(repo, 'sub') })).problems[0]!.code).toBe('not-repo-root')
    expect((await previewProjectSetup(ctx(), { mode: 'open', path: join(dir, 'nope') })).problems[0]!.code).toBe('path-not-found')
  })

  it('creates under the Projects folder, needs the folder when no destination is given', async () => {
    const none = await previewProjectSetup(ctx(), { mode: 'create', name: 'New Thing' })
    expect(none.problems[0]!.code).toBe('no-projects-folder')
    store.projects.setSetting(SETTING.PROJECTS_FOLDER, join(dir, 'Projects'), 'h')
    const { project } = await setupProject(ctx(), { mode: 'create', name: 'New Thing' }, 'h')
    expect(project.path).toBe(join(dir, 'Projects', 'new-thing'))
    expect(git(['rev-list', '--count', 'HEAD'], project.path!)).toBe('1')
  })

  it('create never overwrites: a repo is refused, a plain folder keeps its files', async () => {
    const repo = makeRepo(join(dir, 'existing'))
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: repo })).problems[0]!.code).toBe('already-a-repo')
    mkdirSync(join(dir, 'notes'))
    writeFileSync(join(dir, 'notes', 'a.md'), 'keep')
    const { project } = await setupProject(ctx(), { mode: 'create', path: join(dir, 'notes') }, 'h')
    expect(existsSync(join(project.path!, 'a.md'))).toBe(true)
  })

  it('clones into a destination; a non-empty destination collides and suggests a free one', async () => {
    const src = makeRepo(join(dir, 'src'))
    mkdirSync(join(dir, 'taken'))
    writeFileSync(join(dir, 'taken', 'f'), 'x')
    const pv = await previewProjectSetup(ctx(), { mode: 'clone', url: src, path: join(dir, 'taken') })
    expect(pv.ok).toBe(false)
    expect(pv.problems[0]!.code).toBe('path-exists')
    expect(pv.suggestion?.path).toBe(join(dir, 'taken-2'))
    await expect(setupProject(ctx(), { mode: 'clone', url: src, path: join(dir, 'taken') }, 'h')).rejects.toBeInstanceOf(ProjectSetupError)
    expect(readdirSync(join(dir, 'taken'))).toEqual(['f'])
    const { project } = await setupProject(ctx(), { mode: 'clone', url: src, path: join(dir, 'clone') }, 'h')
    expect(project).toMatchObject({ source: 'cloned', remoteUrl: src, id: 'clone' })
  })

  it('a failed clone removes only what it made', async () => {
    await expect(setupProject(ctx(), { mode: 'clone', url: join(dir, 'no-such-repo'), path: join(dir, 'out') }, 'h')).rejects.toThrow()
    expect(existsSync(join(dir, 'out'))).toBe(false)
  })

  it('refuses a project inside another project or inside the workspaces folder', async () => {
    const repo = makeRepo(join(dir, 'outer'))
    await setupProject(ctx(), { mode: 'open', path: repo }, 'h')
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: join(repo, 'inner') })).problems.map((p) => p.code)).toContain('inside-project')
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: join(dir, 'ws', 'x') })).problems.map((p) => p.code)).toContain('inside-workspaces')
  })
})
