// `maop projects …`, `maop intake --project` and `maop task release`, against
// a temporary MAOP root and real temporary Git repositories.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENT, loadConfig, SETTING, Store } from '@maop/core'
import { runCli } from '../src/index.ts'

let dir: string
let cwd: string
let out: string[]
let err: string[]
const git = (args: string[], at: string) => execFileSync('git', args, { cwd: at, stdio: 'pipe' }).toString().trim()

function makeRepo(name: string): string {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], path)
  return realpathSync(path)
}

function withStore<T>(fn: (s: Store) => T): T {
  const s = new Store(loadConfig(dir).dbPath)
  try {
    return fn(s)
  } finally {
    s.close()
  }
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  out = []
  err = []
  const code = await runCli(argv)
  return { code, out: out.join('\n'), err: err.join('') }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-cli-projects-')))
  writeFileSync(join(dir, 'maop.config.json'), JSON.stringify({ project: 'default', port: 0 }))
  cwd = process.cwd()
  process.chdir(dir)
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => (err.push(String(s)), true)) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(cwd)
  rmSync(dir, { recursive: true, force: true })
})

const PRD = '# Greeting\n\n## Scope\n\nhello.txt only.\n\n## Acceptance criteria\n\n- hello.txt says hello\n'

describe('maop projects', () => {
  it('first run: lists the configured project without a repository and says how to set the Projects folder', async () => {
    const r = await run('projects')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/default\s+default\s+no repository — inline deliverables/)
    expect(r.out).toMatch(/not set — set one with maop projects folder ~\/Projects/)
    const n = await run('projects', 'new', 'idea')
    expect(n.code).toBe(1)
    expect(n.err).toMatch(/no Projects folder is set/)
    expect(n.err).toMatch(/first run: set one with maop projects folder/)
  })

  it('new: previews, --dry-run changes nothing, then creates a repository with a first commit in the Projects folder', async () => {
    expect((await run('projects', 'folder', join(dir, 'Projects'))).code).toBe(0)
    const dry = await run('projects', 'new', 'My Idea', '--dry-run')
    expect(dry.code).toBe(0)
    expect(dry.out).toMatch(/Preview/)
    expect(dry.out).toMatch(/Initialize a Git repository with an initial empty commit/)
    expect(existsSync(join(dir, 'Projects', 'my-idea'))).toBe(false)
    const made = await run('projects', 'new', 'My Idea')
    expect(made.code).toBe(0)
    expect(git(['rev-list', '--count', 'HEAD'], join(dir, 'Projects', 'my-idea'))).toBe('1')
    const list = await run('projects', '--json')
    const json = JSON.parse(list.out) as { projectsFolder: string; projects: { id: string; repo: { branch: string } | null }[] }
    expect(json.projectsFolder).toBe(join(dir, 'Projects'))
    expect(json.projects.find((p) => p.id === 'my-idea')!.repo!.branch).toBe('main')
  })

  it('open registers in place; clone into an occupied folder never overwrites and suggests a free one', async () => {
    const src = makeRepo('src')
    writeFileSync(join(src, 'wip.txt'), 'dirty')
    const o = await run('projects', 'open', src, '--name', 'Source')
    expect(o.code).toBe(0)
    expect(o.out).toMatch(/1 uncommitted change/)
    mkdirSync(join(dir, 'dest'))
    writeFileSync(join(dir, 'dest', 'keep.txt'), 'mine')
    const c = await run('projects', 'clone', src, join(dir, 'dest'))
    expect(c.code).toBe(1)
    expect(c.err).toMatch(/already exists and is not empty; nothing will be overwritten/)
    expect(c.err).toMatch(/try: {5}maop projects clone .*dest-2/)
    const c2 = await run('projects', 'clone', src, join(dir, 'dest-2'))
    expect(c2.code).toBe(0)
    expect(withStore((s) => s.projects.list().map((p) => p.id).sort())).toEqual(['default', 'dest-2', 'source'])
  })

  it('relink gives the legacy default project a repository; rename keeps the id; problems exit 1 with a hint', async () => {
    const repo = makeRepo('repo')
    const bad = await run('projects', 'relink', 'default', join(dir, 'nowhere'))
    expect(bad.code).toBe(1)
    expect(bad.err).toMatch(/does not exist/)
    const ok = await run('projects', 'relink', 'default', repo)
    expect(ok.code).toBe(0)
    expect(withStore((s) => s.projects.get('default')!.path)).toBe(repo)
    expect((await run('projects', 'rename', 'default', 'Main', 'app')).code).toBe(0)
    expect(withStore((s) => s.projects.get('default')!.name)).toBe('Main app')
    const unknown = await runCli(['projects', 'show', 'nope']).catch((e: unknown) => e)
    expect(unknown).toBe(1)
    expect(err.join('')).toMatch(/unknown project "nope" — known projects: default/)
  })

  it('archive is refused while work is unfinished and explains itself; default and unarchive round-trip', async () => {
    withStore((s) => s.createTask({ title: 'open work', project: 'default' }))
    const refused = await run('projects', 'archive', 'default')
    expect(refused.code).toBe(1)
    expect(refused.out).not.toMatch(/pool stops serving it/) // the refusal is the answer; no will-do preview first
    expect(refused.err).toMatch(/1 unfinished task/)
    withStore((s) => s.cancelTask(s.listTasks()[0]!.id, 'human:t', 'done with it'))
    expect((await run('projects', 'default', 'default')).code).toBe(0)
    expect((await run('projects', 'archive', 'default')).code).toBe(0)
    expect(withStore((s) => [s.projects.get('default')!.status, s.projects.getSetting(SETTING.DEFAULT_PROJECT)])).toEqual(['archived', null])
    expect((await run('projects')).out).not.toMatch(/\bdefault\s+default\b/)
    expect((await run('projects', '--all')).out).toMatch(/archived/)
    expect((await run('projects', 'unarchive', 'default')).code).toBe(0)
  })
})

describe('intake into a project', () => {
  it('--project resolves through the registry: unknown ids are refused with the known ones listed', async () => {
    writeFileSync(join(dir, 'prd.md'), PRD)
    const r = await run('intake', 'prd.md', '--project', 'nope')
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/unknown project "nope"/)
    expect(r.err).toMatch(/known projects: default/)
  })

  it('--dispatch shows the target and pins baseBranch/baseCommit on the root task; a draft pins nothing until released', async () => {
    const repo = makeRepo('app')
    expect((await run('projects', 'open', repo)).code).toBe(0)
    writeFileSync(join(dir, 'prd.md'), PRD)
    const head = git(['rev-parse', 'HEAD'], repo)
    const rel = await run('intake', 'prd.md', '--project', 'app', '--outcome', 'greeting', '--owner', 'mike', '--dispatch')
    expect(rel.code).toBe(0)
    expect(rel.out).toMatch(/Base branch:\s+main/)
    expect(rel.out).toMatch(new RegExp(`Base commit:\\s+${head.slice(0, 7)}`))
    expect(rel.out).toMatch(/uncommitted changes in the repository are not visible/)
    const released = withStore((s) => s.listTasks({ project: 'app' })[0]!)
    expect(released.scope).toMatchObject({ repo, baseBranch: 'main', baseCommit: head })

    // a draft, released after the repository moved on
    await run('projects', 'default', 'app')
    expect((await run('intake', 'prd.md', '--outcome', 'again', '--owner', 'mike')).code).toBe(0)
    const draft = withStore((s) => s.listTasks({ state: 'intake' })[0]!)
    expect(draft.project).toBe('app')
    expect(draft.scope['baseCommit']).toBeUndefined()
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'next'], repo)
    const next = git(['rev-parse', 'HEAD'], repo)
    const dry = await run('task', 'release', draft.id, '--dry-run')
    expect(dry.code).toBe(0)
    expect(withStore((s) => s.getTask(draft.id)!.state)).toBe('intake')
    expect((await run('task', 'release', draft.id, '--by', 'mike')).code).toBe(0)
    const after = withStore((s) => s.getTask(draft.id)!)
    expect(after.state).toBe('tasked')
    expect(after.scope).toMatchObject({ baseBranch: 'main', baseCommit: next })
    expect(withStore((s) => s.listEvents({ taskId: draft.id }).some((e) => e.type === EVENT.TASK_REVISED && (e.data['release'] as { baseCommit: string }).baseCommit === next))).toBe(true)
  })

  it('refuses to release into a project whose repository is gone, with the relink hint', async () => {
    const repo = makeRepo('app')
    await run('projects', 'open', repo)
    rmSync(repo, { recursive: true, force: true })
    writeFileSync(join(dir, 'prd.md'), PRD)
    const r = await run('intake', 'prd.md', '--project', 'app', '--outcome', 'o', '--owner', 'mike', '--dispatch')
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/no longer exists/)
    expect(r.err).toMatch(/maop projects relink app <path>/)
    expect(withStore((s) => s.listTasks())).toHaveLength(0)
  })
})
