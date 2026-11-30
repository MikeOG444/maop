import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { EVENT, loadConfig, Store, TERMINAL_STATES, type Task } from '@maop/core'
import { Orchestrator } from '@maop/orchestrator'
import { CliError } from '../args.ts'
import { openCatalog } from '../context.ts'
import { evaluatePoolRun, type EvidenceCheck } from '../demo-evidence.ts'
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

/** The live oversized-PRD release demonstration (Task 10). */
export async function demoLiveTree(_repoRoot: string): Promise<number> {
  throw new CliError('maop demo --live --tree is not implemented yet')
}
