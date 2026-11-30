import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { EVENT, loadConfig, Store, TERMINAL_STATES, type Task, type WorkTreeNode } from '@maop/core'
import { Orchestrator } from '@maop/orchestrator'
import { CliError } from '../args.ts'
import { openCatalog } from '../context.ts'
import { evaluatePoolRun, evaluateTreeRun, type EvidenceCheck } from '../demo-evidence.ts'
import { printTree } from './demo.ts'
import { bold, dim, renderEvent, shortId, table } from '../output.ts'
import { cmdInit } from './init.ts'
import { cmdIntake } from './intake.ts'

const OWNER = 'human:demo'
const PROJECT = 'tidy-docs'
/** What the PRD asks for, matched against each linked child's title and summary. */
const EXPECTED = [
  { name: 'quickstart page', pattern: /quick\s*start/i },
  { name: 'command reference', pattern: /command reference/i },
  { name: 'troubleshooting FAQ', pattern: /\bFAQ\b|troubleshoot/i },
]
const OUTCOME =
  'The quickstart page described by the attached PRD is delivered, together with the command reference ' +
  'and troubleshooting FAQ it is built from, all consistent with the PRD product facts.'
const DEADLINE_MS = 30 * 60_000
/** Long enough to outlast a 30s retry backoff, short enough to watch the workers leave. */
const IDLE_STOP_MS = 45_000

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Why this run can no longer pass without a human, or null while it still can. */
function stuckReason(store: Store, parentId: string): string | null {
  const parent = store.getTask(parentId)!
  const kids = store.listTasks({ parentId })
  for (const t of [parent, ...kids]) {
    if (t.state === 'blocked' || t.state === 'awaiting_approval' || (TERMINAL_STATES.includes(t.state) && t.state !== 'done')) {
      return `'${t.title}' is ${t.state}${t.blockedReason ? `: ${t.blockedReason}` : ''}`
    }
    if (t.state === 'intake') return `the planner left '${t.title}' underspecified (in intake: no owner or outcome)`
  }
  const blocked = store.listEvents({ limit: 1000 }).find((e) => e.type === EVENT.POOL_BLOCKED)
  return blocked ? `pool blocked: ${String(blocked.data['reason'])}` : null
}

/** True once every worker the pool started has been recorded as stopped. */
function allWorkersStopped(store: Store): boolean {
  const events = store.listEvents({ limit: 1000 })
  const stopped = new Set(events.filter((e) => e.type === EVENT.POOL_WORKER_STOPPED).map((e) => e.data['workerId']))
  return events.filter((e) => e.type === EVENT.POOL_WORKER_STARTED).every((e) => stopped.has(e.data['workerId']))
}

function liveRunnerCheck(store: Store, tasks: Task[]): { ok: boolean; detail: string } {
  const runs = tasks.flatMap((t) => store.listRuns({ taskId: t.id }))
  const live = runs.filter((r) => r.runner === 'claude' && r.sessionId)
  const cost = runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0)
  return {
    ok: runs.length > 0 && live.length === runs.length,
    detail: `${live.length}/${runs.length} runs came from live claude sessions (reported cost $${cost.toFixed(2)})`,
  }
}

/**
 * One small PRD through the normal front door with live agents: `maop init`,
 * `maop intake --dispatch`, and the production orchestrator loop. The demo only
 * watches. It approves nothing, revises nothing, and signals no worker before
 * it has judged the run.
 */
export async function demoLive(repoRoot: string): Promise<number> {
  const root = process.cwd()
  if (resolve(root) === resolve(repoRoot) || resolve(root).startsWith(resolve(repoRoot) + sep)) {
    throw new CliError('run the live demo outside the MAOP checkout: agents work in directories under the current one')
  }
  if (existsSync(join(root, 'maop.config.json')) || existsSync(join(root, '.maop'))) {
    throw new CliError('the live demo needs a fresh directory: this one already holds a MAOP project')
  }

  console.log(bold('MAOP live demo — one small PRD, live claude agents, zero hand-started workers'))
  console.log(dim('this makes real model calls and usually takes several minutes\n'))

  await cmdInit([])
  const configPath = join(root, 'maop.config.json')
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  raw['port'] = 0 // any free port: never collide with a running orchestrator
  raw['project'] = PROJECT // a named project: planned jobs must inherit it to be served
  raw['pool'] = { enabled: true, maxWorkers: 2, runner: 'claude', roles: 'all', idleStopMs: IDLE_STOP_MS, pollMs: 1000 }
  writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n')

  const prd = join(root, 'prd.md')
  copyFileSync(join(repoRoot, 'examples', 'live-demo-prd.md'), prd)
  console.log(bold('\n$ maop intake prd.md --outcome "…" --owner human:demo --dispatch'))
  await cmdIntake([prd, '--outcome', OUTCOME, '--owner', OWNER, '--dispatch'])

  const config = loadConfig(root)
  const store = new Store(config.dbPath)
  const parent = store.listTasks()[0]!
  const labels = new Map<string, string>([[parent.id, 'PRD']])
  let lastSeq = 0
  const drain = () => {
    for (const e of store.listEvents({ afterSeq: lastSeq, limit: 1000 })) {
      for (const [i, kid] of store.listTasks({ parentId: parent.id }).entries()) {
        if (!labels.has(kid.id)) labels.set(kid.id, `J${i + 1}`)
      }
      console.log(renderEvent(e, (id) => (id ? labels.get(id) ?? shortId(id) : '-')))
      lastSeq = e.seq
    }
  }

  console.log('')
  const started = Date.now()
  const handle = new Orchestrator({ config, store, catalog: openCatalog(config) }).start()
  try {
    await handle.ready
    let failure: string | null = null
    for (;;) {
      drain()
      failure = stuckReason(store, parent.id)
      if (failure) break
      if (store.getTask(parent.id)!.state === 'done' && allWorkersStopped(store)) break
      if (Date.now() - started > DEADLINE_MS) {
        failure = `not finished (workers included) after ${DEADLINE_MS / 60_000} minutes`
        break
      }
      await sleepMs(1000)
    }
    drain()

    // Judge BEFORE handle.stop(): from here on a worker exit is no longer its own.
    const tasks = [store.getTask(parent.id)!, ...store.listTasks({ parentId: parent.id })]
    const checks: (Omit<EvidenceCheck, 'id'> & { id: string })[] = [
      ...(await evaluatePoolRun(store, parent.id, {
        fetchPath: (path) => fetch(`http://127.0.0.1:${handle.port()}${path}`),
        expected: EXPECTED,
      })),
      { id: 'live-runner', ...liveRunnerCheck(store, tasks) },
    ]

    console.log('')
    console.log(table(['task', 'id', 'role', 'state', 'title'], tasks.map((t) => [labels.get(t.id) ?? '?', t.id, t.role ?? '-', t.state, t.title])))
    console.log('')
    console.log(bold('Pass criteria (read from the shared record):'))
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : bold('FAIL')}  ${c.id.padEnd(20)} ${c.detail}`)
    const final = store.latestDelivery(parent.id)?.artifact
    if (final) {
      console.log(`\n${bold('The PRD task now carries:')} ${final.summary}`)
      for (const l of final.links ?? []) {
        console.log(`  - ${l.title}: http://127.0.0.1:${handle.port()}${l.href}  ${dim(`(verified ${l.verificationId})`)}`)
      }
    }

    console.log(dim(`\nrecord kept at ${config.dbPath} (${((Date.now() - started) / 1000).toFixed(0)}s)`))
    if (failure) process.stderr.write(`maop demo --live: ${failure}\n`)
    if (!failure && checks.every((c) => c.ok)) {
      console.log(bold('Live demo PASSED'))
      return 0
    }
    process.stderr.write('maop demo --live: FAILED\n')
    return 1
  } finally {
    await handle.stop()
    store.close()
  }
}


// ---------------------------------------------------------------------------
// Live oversized-PRD planning: the sizing check and the release demonstration
// ---------------------------------------------------------------------------

/** Refuse to run inside the MAOP checkout or over an existing project. */
function assertFreshDir(root: string, repoRoot: string): void {
  if (resolve(root) === resolve(repoRoot) || resolve(root).startsWith(resolve(repoRoot) + sep)) {
    throw new CliError('run the live demo outside the MAOP checkout: agents work in directories under the current one')
  }
  if (existsSync(join(root, 'maop.config.json')) || existsSync(join(root, '.maop'))) {
    throw new CliError('the live demo needs a fresh directory: this one already holds a MAOP project')
  }
}

/** maop init in the cwd, then a named project with the managed claude pool. */
async function initLiveProject(project: string, maxWorkers: number): Promise<void> {
  await cmdInit([])
  const configPath = join(process.cwd(), 'maop.config.json')
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  raw['port'] = 0
  raw['project'] = project
  raw['pool'] = { enabled: true, maxWorkers, runner: 'claude', roles: 'all', idleStopMs: IDLE_STOP_MS, pollMs: 1000 }
  writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n')
}

/** Why this tree can no longer finish without a human, or null while it still can. */
function treeStuck(store: Store, rootId: string): string | null {
  for (const t of [store.getTask(rootId)!, ...store.descendants(rootId)]) {
    if (t.state === 'blocked' || t.state === 'awaiting_approval' || t.state === 'intake' || (TERMINAL_STATES.includes(t.state) && t.state !== 'done')) {
      return `'${t.title}' is ${t.state}${t.blockedReason ? `: ${t.blockedReason}` : ''}`
    }
  }
  const blocked = store.listEvents({ limit: 1000 }).find((e) => e.type === EVENT.POOL_BLOCKED)
  return blocked ? `pool blocked: ${String(blocked.data['reason'])}` : null
}

const TREE_PROJECT = 'launch-docs'
const TREE_OUTCOME =
  'The tidy launch kit in the attached PRD is delivered: verified user documentation, the launch announcement, ' +
  'and the three support replies, all consistent with the PRD product facts.'

/**
 * The release demonstration: one oversized PRD through normal intake in a
 * named project starting with zero workers, live claude agents, the
 * production orchestrator. Nobody resubmits a brief, starts a worker, or
 * repairs a dependency: the demo only watches, then judges the record and
 * the tree API before stopping anything.
 */
export async function demoLiveTree(repoRoot: string): Promise<number> {
  const root = process.cwd()
  assertFreshDir(root, repoRoot)
  console.log(bold('MAOP live tree demo — one oversized PRD, live claude agents, zero hand-started workers'))
  console.log(dim('this makes real model calls and usually takes 10–20 minutes\n'))
  await initLiveProject(TREE_PROJECT, 2)
  const prd = join(root, 'prd.md')
  copyFileSync(join(repoRoot, 'examples', 'oversized-prd.md'), prd)
  console.log(bold('\n$ maop intake prd.md --outcome "…" --owner human:demo --dispatch'))
  await cmdIntake([prd, '--outcome', TREE_OUTCOME, '--owner', OWNER, '--dispatch'])

  const config = loadConfig(root)
  const store = new Store(config.dbPath)
  const rootTask = store.listTasks()[0]!
  let lastSeq = 0
  const drain = () => {
    for (const e of store.listEvents({ afterSeq: lastSeq, limit: 1000 })) {
      console.log(renderEvent(e, (id) => (id ? store.getTask(id)?.title.slice(0, 24) ?? shortId(id) : '-')))
      lastSeq = e.seq
    }
  }
  const started = Date.now()
  const handle = new Orchestrator({ config, store, catalog: openCatalog(config) }).start()
  try {
    await handle.ready
    const base = `http://127.0.0.1:${handle.port()}`
    console.log(dim(`dashboard workflow map: ${base}/#map\n`))
    let failure: string | null = null
    for (;;) {
      drain()
      failure = treeStuck(store, rootTask.id)
      if (failure) break
      if (store.getTask(rootTask.id)!.state === 'done' && allWorkersStopped(store)) break
      if (Date.now() - started > TREE_DEADLINE_MS) {
        failure = `not finished (workers included) after ${TREE_DEADLINE_MS / 60_000} minutes`
        break
      }
      await sleepMs(1000)
    }
    drain()

    // Judge BEFORE handle.stop(): from here on a worker exit is no longer its own.
    const tasks = [store.getTask(rootTask.id)!, ...store.descendants(rootTask.id)]
    const fetchPath = (path: string) => fetch(`${base}${path}`)
    const res = await fetchPath(`/api/tasks/${rootTask.id}/tree`)
    const tree = res.ok ? ((await res.json()) as WorkTreeNode) : null
    const nodes: WorkTreeNode[] = []
    const walk = (n: WorkTreeNode) => {
      nodes.push(n)
      n.children.forEach(walk)
    }
    if (tree) walk(tree)
    const mismatched = nodes.filter((n) => store.getTask(n.task.id)?.state !== n.task.state)
    const checks: (Omit<EvidenceCheck, 'id'> & { id: string })[] = [
      ...(await evaluateTreeRun(store, rootTask.id, {
        fetchPath,
        minDepth: 1,
        expected: [
          { name: 'launch announcement', pattern: /announce/i },
          { name: 'support replies', pattern: /support|repl/i },
        ],
      })),
      { id: 'live-runner', ...liveRunnerCheck(store, tasks) },
      {
        id: 'tree-api',
        ok: tree !== null && nodes.length === tasks.length && mismatched.length === 0,
        detail: tree
          ? `GET /api/tasks/:root/tree returned ${nodes.length}/${tasks.length} tasks${mismatched.length ? `, ${mismatched.length} with a stale state` : ' with their final states'} (map: ${base}/#map)`
          : `GET /api/tasks/:root/tree answered ${res.status}`,
      },
    ]
    console.log('')
    console.log(bold('Work tree (GET /api/tasks/:id/tree — the dashboard PRD workflow map):'))
    if (tree) printTree(tree)
    console.log('')
    console.log(bold('Pass criteria (read from the shared record and the tree API):'))
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : bold('FAIL')}  ${c.id.padEnd(20)} ${c.detail}`)
    const final = store.latestDelivery(rootTask.id)?.artifact
    if (final) {
      console.log(`\n${bold('The PRD task carries:')} ${final.summary}`)
      for (const l of final.links ?? []) console.log(`  - ${l.title}: ${base}${l.href}  ${dim(`(verified ${l.verificationId})`)}`)
    }
    console.log(dim(`\nrecord kept at ${config.dbPath} (${((Date.now() - started) / 1000).toFixed(0)}s)`))
    if (failure) process.stderr.write(`maop demo --live --tree: ${failure}\n`)
    if (!failure && checks.every((c) => c.ok)) {
      console.log(bold('Live tree demo PASSED'))
      return 0
    }
    process.stderr.write('maop demo --live --tree: FAILED\n')
    return 1
  } finally {
    await handle.stop()
    store.close()
  }
}

const TREE_DEADLINE_MS = 45 * 60_000
const SIZING_DEADLINE_MS = 15 * 60_000

const SIZING_FIXTURES: { file: string; expect: 'single' | 'flat' | 'oversized'; outcome: string }[] = [
  { file: 'long-bounded.md', expect: 'single', outcome: 'The tidy error-message reference page is rewritten as specified.' },
  { file: 'multi-task.md', expect: 'flat', outcome: 'The three tidy documentation pages are written as specified.' },
  { file: 'short-broad.md', expect: 'oversized', outcome: 'The athlete video feedback launch work is planned and specified.' },
]

/**
 * The sizing acceptance check with a live planner: each fixture is released
 * through normal intake in its own project, and the run stops as soon as the
 * planner's size decision is recorded (for the oversized fixture: once a child
 * brief has had its own planning pass). Remaining work is canceled, not run.
 */
export async function demoLiveSizing(repoRoot: string): Promise<number> {
  const top = process.cwd()
  assertFreshDir(top, repoRoot)
  console.log(bold('MAOP live sizing check — three fixtures, live claude planner'))
  const rows: string[][] = []
  let ok = true
  for (const f of SIZING_FIXTURES) {
    const dir = join(top, f.file.replace(/\.md$/, ''))
    mkdirSync(dir, { recursive: true })
    process.chdir(dir)
    try {
      await initLiveProject(f.file.replace(/\.md$/, ''), 2)
      copyFileSync(join(repoRoot, 'examples', 'sizing', f.file), join(dir, 'prd.md'))
      console.log(bold(`\n$ maop intake ${f.file} --dispatch`))
      await cmdIntake([join(dir, 'prd.md'), '--outcome', f.outcome, '--owner', OWNER, '--dispatch'])
      const config = loadConfig(dir)
      const store = new Store(config.dbPath)
      const rootTask = store.listTasks()[0]!
      const handle = new Orchestrator({ config, store, catalog: openCatalog(config) }).start()
      const started = Date.now()
      let size = '(none)'
      let rationale = ''
      let second = ''
      try {
        await handle.ready
        for (;;) {
          const plan = store.listPlans(rootTask.id).find((p) => p.status === 'applied')
          if (plan) {
            size = plan.size
            rationale = plan.rationale
            const briefPlan = store.descendants(rootTask.id).map((t) => ({ t, p: store.listPlans(t.id).find((x) => x.status === 'applied') })).find((x) => x.p)
            if (f.expect !== 'oversized' || plan.size !== 'oversized') break
            if (briefPlan) {
              second = `'${briefPlan.t.title}' planned ${briefPlan.p!.size}`
              break
            }
          }
          const stuck = treeStuck(store, rootTask.id)
          if (stuck || Date.now() - started > SIZING_DEADLINE_MS) {
            rationale = stuck ?? 'timed out'
            break
          }
          await sleepMs(1000)
        }
        for (const t of [store.getTask(rootTask.id)!, ...store.descendants(rootTask.id)]) {
          if (!TERMINAL_STATES.includes(t.state)) store.cancelTask(t.id, OWNER, 'sizing check complete')
        }
      } finally {
        await handle.stop()
        store.close()
      }
      const pass = size === f.expect && (f.expect !== 'oversized' || second !== '')
      if (!pass) ok = false
      rows.push([f.file, f.expect, size, f.expect === 'oversized' ? second || '(none)' : '-', pass ? 'PASS' : 'FAIL'])
      console.log(dim(`  ${f.file}: ${size} — ${rationale}`))
    } finally {
      process.chdir(top)
    }
  }
  console.log('')
  console.log(table(['fixture', 'expected', 'planner chose', 'second planning pass', 'result'], rows))
  console.log(ok ? bold('Live sizing check PASSED') : bold('Live sizing check FAILED'))
  return ok ? 0 : 1
}
