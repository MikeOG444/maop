// maop result: shows a PRD's published code result and runs the owner's
// explicit actions on it, against a real temporary project repository.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadConfig, setupProject, Store } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { Worker } from '@maop/harness'
import { Orchestrator } from '@maop/orchestrator'
import { CliError } from '../src/args.ts'
import { cmdResult } from '../src/commands/result.ts'

let dir: string
let cwd: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'maop-result-cli-')))
  writeFileSync(join(dir, 'maop.config.json'), JSON.stringify({ project: 'app' }))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  cwd = process.cwd()
  process.chdir(dir)
})
afterEach(() => {
  process.chdir(cwd)
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('shows the published branch and commands, and merges only when asked', async () => {
  const base = loadConfig(dir)
  const store = new Store(base.dbPath)
  const { project } = await setupProject({ registry: store.projects, workspacesDir: base.workspacesDir, cwd: dir }, { mode: 'create', path: join(dir, 'app') }, 'human:mike')
  const config = { ...base, project: project.id }
  const catalog = loadCatalog(config.catalogDir)
  const orch = new Orchestrator({ config, store, catalog })
  const workers = [
    new Worker({ config, store, catalog, roles: ['implementer'], runner: 'mock', id: 'i' }),
    new Worker({ config, store, catalog, roles: ['verifier'], runner: 'mock', id: 'v' }),
  ]
  const t = store.createTask(
    { project: project.id, title: 'Add hello', outcome: 'o', owner: 'human:mike', role: 'implementer', acceptanceCriteria: ['hello exists'], deliverable: 'a commit', scope: { notes: 'n', mock: { commit: { files: { 'hello.txt': 'hi\n' } } } } },
    'human:mike'
  )
  vi.spyOn(console, 'log').mockImplementation(() => {})
  for (let i = 0; i < 12 && store.git.publication(t.id, store.git.rootResult(t.id)?.commit ?? '')?.status !== 'succeeded'; i++) {
    orch.tick()
    await orch.delivery.tick()
    for (const w of workers) await w.tick()
  }
  store.close()

  const lines: string[] = []
  vi.mocked(console.log).mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')))
  expect(await cmdResult([t.id, '--diff'])).toBe(0)
  const out = lines.join('\n')
  expect(out).toMatch(/published/)
  expect(out).toMatch(/maop\/add-hello-[0-9a-f]{6}/)
  expect(out).toContain(`git -C ${project.path} switch maop/add-hello-`)
  expect(out).toContain('+hi')

  await expect(cmdResult([t.id, 'push'])).rejects.toThrow(CliError)
  expect(await cmdResult([t.id, 'merge', '--by', 'mike'])).toBe(0)
  const git = (...a: string[]) => execFileSync('git', a, { cwd: project.path!, encoding: 'utf8' }).trim()
  expect(git('show', 'main:hello.txt')).toBe('hi')
})
