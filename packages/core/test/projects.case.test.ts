// Regression: on a case-insensitive disk (macOS default) a Projects folder
// typed as ~/Projects while the folder is ~/projects made a freshly created
// project report "no longer a Git repository root": the typed case was
// stored, git reported the on-disk case, and the two strings differed.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SETTING, Store, previewProjectSetup, repoStatus, setupProject } from '../src/index.ts'

let dir: string
let store: Store
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'maop-case-')))
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const caseInsensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'maop-ci-probe-'))
  try {
    return existsSync(probe.toUpperCase().replace(tmpdir().toUpperCase(), tmpdir()))
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()

it.skipIf(!caseInsensitive)('a Projects folder typed in another case than the disk still yields a healthy repository', async () => {
  mkdirSync(join(dir, 'projects')) // on disk: lowercase
  store.projects.setSetting(SETTING.PROJECTS_FOLDER, join(dir, 'Projects'), 'human:t') // typed: capitalized
  const ctx = { registry: store.projects, workspacesDir: join(dir, 'ws'), cwd: dir }
  const { project } = await setupProject(ctx, { mode: 'create', name: 'project-test' }, 'human:t')
  // stored in the disk's own case, so it matches what git reports
  expect(project.path).toBe(join(dir, 'projects', 'project-test'))
  const status = await repoStatus(project.path!)
  expect(status.isRepo).toBe(true)
  // and opening it again by the other spelling finds the same project
  const again = await previewProjectSetup(ctx, { mode: 'open', path: join(dir, 'Projects', 'project-test') })
  expect(again.existing?.id).toBe('project-test')
})

it.skipIf(!caseInsensitive)('a project recorded in another case is stored in its on-disk spelling when the record opens', async () => {
  const file = join(dir, 'm.db')
  mkdirSync(join(dir, 'projects', 'app'), { recursive: true })
  const s1 = new Store(file)
  s1.projects.register({ id: 'app', name: 'app', path: join(dir, 'Projects', 'app'), source: 'created' }, 'human:t')
  s1.close()
  const s2 = new Store(file)
  expect(s2.projects.get('app')!.path).toBe(join(dir, 'projects', 'app'))
  s2.close()
})
