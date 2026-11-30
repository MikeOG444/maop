// Regression (PR #2 review): a code verifier started on the task branch TIP
// while the prompt named the delivered commit: advancing the branch after the
// delivery meant the verifier read a different version than it was asked to
// verify. Verification now runs in a clean checkout at the recorded SHA, and
// setup fails when that commit is unavailable.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaopConfigSchema, Store, type Delivery, type MaopConfig, type Task } from '@maop/core'
import { prepareVerifyWorkspace, prepareWorkspace } from '../src/workspace.ts'
import { fullSpec } from '../../core/test/helpers.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim()

let dir: string
let origin: string
let config: MaopConfig
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-verify-ws-'))
  origin = join(dir, 'origin')
  execFileSync('git', ['init', '-q', '-b', 'main', origin])
  writeFileSync(join(origin, 'README.md'), 'base\n')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'base')
  config = { ...MaopConfigSchema.parse({}), root: dir, workspacesDir: join(dir, 'ws'), catalogDir: join(dir, 'catalog') }
  store = new Store(':memory:')
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function deliveredTask(): { task: Task; exec: string; delivered: string } {
  const task = store.createTask(fullSpec({ scope: { repo: origin, notes: 'code' } }), 'human:mike')
  return { task, exec: '', delivered: '' }
}

async function executeAndAdvance() {
  const { task } = deliveredTask()
  const exec = await prepareWorkspace(task, config)
  writeFileSync(join(exec, 'feature.txt'), 'delivered version\n')
  git(exec, 'add', 'feature.txt')
  git(exec, 'commit', '-qm', 'deliver')
  const delivered = git(exec, 'rev-parse', 'HEAD')
  // the branch moves on after the delivery was recorded
  writeFileSync(join(exec, 'feature.txt'), 'a LATER version\n')
  git(exec, 'commit', '-qam', 'later')
  const delivery = { artifact: { kind: 'git', commit: delivered, repo: origin, summary: 's' } } as unknown as Delivery
  return { task, exec, delivered, delivery }
}

describe('verification checkout', () => {
  it('opens a clean, separate checkout at exactly the delivered commit, not the branch tip', async () => {
    const { task, exec, delivered, delivery } = await executeAndAdvance()
    const vdir = await prepareVerifyWorkspace(task, delivery, config)
    expect(vdir).not.toBe(exec)
    expect(git(vdir, 'rev-parse', 'HEAD')).toBe(delivered)
    expect(readFileSync(join(vdir, 'feature.txt'), 'utf8')).toBe('delivered version\n')
    expect(git(vdir, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    expect(existsSync(join(vdir, '.maop'))).toBe(true)
  })

  it('is rebuilt from scratch each time, so leftovers cannot leak into a verification', async () => {
    const { task, delivery } = await executeAndAdvance()
    const vdir = await prepareVerifyWorkspace(task, delivery, config)
    writeFileSync(join(vdir, 'feature.txt'), 'tampered\n')
    writeFileSync(join(vdir, 'stray.txt'), 'x\n')
    const again = await prepareVerifyWorkspace(task, delivery, config)
    expect(readFileSync(join(again, 'feature.txt'), 'utf8')).toBe('delivered version\n')
    expect(existsSync(join(again, 'stray.txt'))).toBe(false)
  })

  it('fails setup when the recorded commit is unavailable', async () => {
    const { task } = await executeAndAdvance()
    const missing = { artifact: { kind: 'git', commit: 'deadbeef'.repeat(5), repo: origin, summary: 's' } } as unknown as Delivery
    await expect(prepareVerifyWorkspace(task, missing, config)).rejects.toThrow(/commit deadbeefdeadbeef.* is not available/)
  })

  it('fails setup when the delivery records no commit', async () => {
    const { task } = await executeAndAdvance()
    const none = { artifact: { kind: 'git', repo: origin, summary: 's' } } as unknown as Delivery
    await expect(prepareVerifyWorkspace(task, none, config)).rejects.toThrow(/records no commit/)
  })
})

describe('the worker verifies code in that checkout', () => {
  it('a verify claim runs the verifier at the recorded commit, and fails setup when it is gone', async () => {
    const { scaffoldDefaultCatalog, loadCatalog } = await import('@maop/catalog')
    const { Worker } = await import('../src/worker.ts')
    const { ANY_VERSION } = await import('../../core/test/helpers.ts')
    scaffoldDefaultCatalog(config.catalogDir)
    const catalog = loadCatalog(config.catalogDir)
    const { task, delivered } = await executeAndAdvance()
    store.transition(task.id, ['tasked'], 'ready', 'test')
    const exec = store.claimNext({ agentId: 'agent:w', roles: ['implementer'], roleVersions: ANY_VERSION, taskId: task.id })!
    store.completeStep(exec.claim.token, { status: 'delivered', artifact: { kind: 'git', repo: origin, commit: delivered, summary: 's' }, checks: [{ name: 'test', status: 'pass' }] }, 'agent:w')

    const worker = new Worker({ config, store, catalog, roles: ['verifier'], runner: 'mock', id: 'v1' })
    let seenHead = ''
    ;(worker as unknown as { runner: unknown }).runner = {
      kind: 'mock',
      available: async () => true,
      run: async (ctx: { workspaceDir: string; assignment: { task: Task } }) => {
        seenHead = git(ctx.workspaceDir, 'rev-parse', 'HEAD')
        return {
          outcome: {
            status: 'delivered',
            verification: { verdict: 'pass', criteria: ctx.assignment.task.acceptanceCriteria.map((c) => ({ id: c.id, status: 'pass', evidence: 'read it' })) },
          },
        }
      },
    }
    await worker.tick()
    expect(seenHead).toBe(delivered)
    expect(store.getTask(task.id)!.state).toBe('verified')

    // a delivery whose commit no longer exists anywhere: setup fails, the attempt does not verify
    const t2 = store.createTask(fullSpec({ title: 'Gone', scope: { repo: origin, notes: 'code' } }), 'human:mike')
    store.transition(t2.id, ['tasked'], 'ready', 'test')
    const e2 = store.claimNext({ agentId: 'agent:w', roles: ['implementer'], roleVersions: ANY_VERSION, taskId: t2.id })!
    store.completeStep(e2.claim.token, { status: 'delivered', artifact: { kind: 'git', repo: origin, commit: 'deadbeef'.repeat(5), summary: 's' }, checks: [{ name: 'test', status: 'pass' }] }, 'agent:w')
    seenHead = ''
    await worker.tick()
    expect(seenHead).toBe('') // the verifier never ran
    const run = store.listRuns({ taskId: t2.id }).find((r) => r.step === 'verify')!
    expect(run.outcomeStatus).toBe('failed')
    expect(store.getTask(t2.id)!.state).toBe('delivered') // retried, never verified
  })
})
