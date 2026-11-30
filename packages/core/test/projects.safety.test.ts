import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectSetupError, Store, previewProjectSetup, setupProject } from '../src/index.ts'

let dir: string
let store: Store
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
const commit = (cwd: string, msg: string) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', msg], cwd)

function makeRepo(path: string): string {
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'main'], path)
  commit(path, 'init')
  return realpathSync(path)
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-projsafe-')))
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const ctx = (extra: Record<string, string> = {}) => ({ registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir, ...extra })

function withHistory(name: string): string {
  const f = makeRepo(join(dir, name))
  writeFileSync(join(f, 'a'), 'a')
  git(['add', 'a'], f)
  commit(f, 'history')
  return f
}

describe('setup never destroys what it did not make', () => {
  const damages: [string, (f: string) => void][] = [
    ['HEAD garbage', (f) => writeFileSync(join(f, '.git', 'HEAD'), 'garbage\n')],
    ['HEAD empty', (f) => writeFileSync(join(f, '.git', 'HEAD'), '')],
    ['HEAD missing', (f) => rmSync(join(f, '.git', 'HEAD'))],
    [
      'dangling worktree gitfile',
      (f) => {
        rmSync(join(f, '.git'), { recursive: true })
        writeFileSync(join(f, '.git'), 'gitdir: /nonexistent/main/.git/worktrees/x\n')
      },
    ],
  ]

  it.each(damages)('create refuses a folder whose .git is damaged (%s) and keeps the history', async (_n, damage) => {
    const f = withHistory('damaged')
    damage(f)
    const wasDir = isDir(join(f, '.git'))
    const pv = await previewProjectSetup(ctx(), { mode: 'create', path: f })
    expect(pv.ok).toBe(false)
    expect(pv.problems.map((p) => p.code)).toEqual(['damaged-repo'])
    expect(pv.problems[0]!.hint).toMatch(/git fsck/)
    await expect(setupProject(ctx(), { mode: 'create', path: f }, 'h')).rejects.toBeInstanceOf(ProjectSetupError)
    expect(existsSync(join(f, '.git'))).toBe(true)
    if (wasDir) expect(existsSync(join(f, '.git', 'objects'))).toBe(true)
  })

  it('open of a damaged repository says so and does not suggest New', async () => {
    const f = withHistory('damaged')
    writeFileSync(join(f, '.git', 'HEAD'), 'garbage\n')
    const pv = await previewProjectSetup(ctx(), { mode: 'open', path: f })
    expect(pv.problems[0]!.code).toBe('damaged-repo')
    expect(pv.problems[0]!.hint).not.toMatch(/New/)
  })

  it('two concurrent clones to one destination never delete each other', async () => {
    const src = makeRepo(join(dir, 'src'))
    for (let i = 0; i < 200; i++) writeFileSync(join(src, `f${i}`), 'x'.repeat(2000) + i)
    git(['add', '.'], src)
    commit(src, 'base')
    for (let k = 0; k < 4; k++) {
      const s = new Store(':memory:')
      const c = { registry: s.projects, workspacesDir: join(dir, 'ws'), cwd: dir }
      const dest = join(dir, `dest${k}`)
      const r = await Promise.allSettled(
        [1, 2].map((i) => new Promise((res) => setTimeout(res, i * k * 3)).then(() => setupProject(c, { mode: 'clone', url: 'file://' + src, path: dest }, 'h'))),
      )
      expect(r.filter((x) => x.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
      expect(git(['rev-parse', 'HEAD'], dest)).toBe(git(['rev-parse', 'HEAD'], src))
      expect(readdirSync(dest).length).toBe(201) // 200 files + .git
      s.close()
    }
    expect(readdirSync(dir).filter((f) => f.startsWith('.maop-clone-'))).toEqual([])
  })

  it('two concurrent creates of one new folder leave exactly one intact repository', async () => {
    const dest = join(dir, 'fresh')
    const s2 = new Store(':memory:')
    const r = await Promise.allSettled([
      setupProject(ctx(), { mode: 'create', path: dest }, 'h'),
      setupProject({ registry: s2.projects, workspacesDir: join(dir, 'ws'), cwd: dir }, { mode: 'create', path: dest }, 'h'),
    ])
    s2.close()
    expect(r.filter((x) => x.status === 'fulfilled').length).toBe(1)
    expect(git(['rev-list', '--count', 'HEAD'], dest)).toBe('1')
  })
})

describe('a project never contains another project or MAOP', () => {
  it('create refuses a folder that contains a project, MAOP, or its workspaces', async () => {
    const outer = join(dir, 'outer')
    const inner = makeRepo(join(outer, 'inner'))
    await setupProject(ctx(), { mode: 'open', path: inner }, 'h')
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: outer })).problems.map((p) => p.code)).toContain('contains-project')
    // the folder holding MAOP's workspaces
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: dir })).problems.map((p) => p.code)).toContain('contains-maop')
    // a folder that is a MAOP root
    const root = join(dir, 'maoproot')
    mkdirSync(root)
    writeFileSync(join(root, 'maop.config.json'), '{}')
    expect((await previewProjectSetup(ctx(), { mode: 'create', path: root })).problems.map((p) => p.code)).toContain('contains-maop')
    // a folder containing the configured MAOP root
    expect((await previewProjectSetup(ctx({ maopRoot: join(dir, 'm', 'r') }), { mode: 'create', path: join(dir, 'm') })).problems.map((p) => p.code)).toContain('contains-maop')
  })

  it('open refuses the MAOP root; create inside a project says to choose a folder outside it', async () => {
    const root = makeRepo(join(dir, 'maop'))
    expect((await previewProjectSetup(ctx({ maopRoot: root }), { mode: 'open', path: root })).problems.map((p) => p.code)).toContain('contains-maop')
    const repo = makeRepo(join(dir, 'proj'))
    await setupProject(ctx(), { mode: 'open', path: repo }, 'h')
    const pv = await previewProjectSetup(ctx(), { mode: 'create', path: join(repo, 'inner') })
    expect(pv.problems.find((x) => x.code === 'inside-project')!.hint).toBe(`choose a folder outside ${repo}`)
  })

  it('init-in-place says exactly what happens to existing files', async () => {
    mkdirSync(join(dir, 'notes'))
    writeFileSync(join(dir, 'notes', 'a.md'), 'x')
    writeFileSync(join(dir, 'notes', 'b.md'), 'x')
    const pv = await previewProjectSetup(ctx(), { mode: 'create', path: join(dir, 'notes') })
    expect(pv.actions).toEqual([`Initialize Git in ${join(dir, 'notes')} and make an initial empty commit; your 2 existing file(s) stay untracked`])
  })
})
