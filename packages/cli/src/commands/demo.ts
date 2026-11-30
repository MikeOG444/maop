import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  TERMINAL_STATES,
  type MaopConfig,
  type PlanChild,
  workTree,
  type WorkTreeNode,
  type Store,
  type Task,
  type TaskSpecInput,
  type WorkerOutcome,
} from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { createApp, Orchestrator, WorkerPool } from '@maop/orchestrator'
import { Worker } from '@maop/harness'
import { CliError, parseArgs } from '../args.ts'
import { evaluatePoolRun, evaluateTreeRun } from '../demo-evidence.ts'
import { demoLive, demoLiveSizing, demoLiveTree } from './demo-live.ts'
import { openContext, type Catalog } from '../context.ts'
import { bold, dim, renderEvent, shortId, table } from '../output.ts'

const HELP = `${bold('maop demo')} — deterministic end-to-end proof with the mock runner

Usage: maop demo [--pool | --tree | --live [--tree | --sizing]]

Without --pool: fully in-process. Creates three tasks (A research →
B implement → C ship, C requires a human ack), then drives one
orchestrator, one mock-runner executor and an independent mock-runner
verifier (claimNext refuses self-verification) tick-by-tick through the
full lifecycle:

  created → routed → executed → delivered → verified → presented → done

With --pool: the zero-workers proof. Releases ONE role-less PRD-style
task against an EMPTY worker pool (maxWorkers 2, mock runner) and lets
MAOP manage its own workers: the pool starts a worker for the planner,
the plan fans out into three jobs (two independent, one dependent on
both), the pool adds a second worker as demand grows, the two
independent jobs run in parallel on real spawned worker processes,
every delivery is verified by a DIFFERENT worker than the one that made
it, and the workers exit by themselves. Nobody runs a worker command.
It fails unless the record shows all of that, parallelism included.

With --tree: the oversized-PRD proof (mock runner, named project
tree-demo, zero workers, limit two). One released PRD is planned as
oversized: a "Video upload" brief gets its own planning pass (two parallel
tasks), a privacy notice runs independently, and coach feedback waits for
the verified upload work. Both parents are assembled by MAOP and verified
independently against their own criteria. It passes only on what the record
shows: the second planning pass, parallel work, the dependency wait, no
duplicates, one project, and independent closure.

With --live: the same criteria with real claude agents (needs the claude
runner; makes real model calls). Sets up a fresh project, releases a small
PRD with 'maop intake --dispatch', and runs the production orchestrator.
The planner decides the jobs and their dependencies; the demo only watches.
Run it in an empty directory outside this checkout.

Human touchpoints are simulated and loudly announced; in real use they
happen in the dashboard. Run it in a scratch directory — it refuses to
touch a shared record that already has live tasks.`

const DEMO_ACTOR = 'human:demo'
const MAX_ITERATIONS = 200

// The checkout this source tree lives in — printed command suggestions must be
// runnable as documented, and `maop` is not on PATH in the run-from-source
// setup. `npm run` always executes with cwd = the repo root, so a suggestion
// that must run in *another* directory invokes the CLI entry point directly.
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url)).replace(/\/$/, '')
const MAOP_FROM_ANYWHERE = `${REPO_ROOT}/node_modules/.bin/tsx ${REPO_ROOT}/packages/cli/src/main.ts`

/** Mock outcomes the harness's mock runner replays, keyed by step. */
function mockScope(execute: WorkerOutcome, criteria: string[]): Record<string, unknown> {
  const verify: WorkerOutcome = {
    status: 'delivered',
    artifact: { kind: 'none', summary: 'verification report from the mock verifier' },
    verification: {
      verdict: 'pass',
      criteria: criteria.map((criterion) => ({ criterion, status: 'pass', evidence: 'checked by mock verifier' })),
    },
  }
  // a recorded scope is part of every complete handoff (core/handoff.ts)
  return { notes: 'Demo work: mock runner, inline artifacts only', mock: { execute, verify } }
}

function pickRole(available: string[], ...preferred: string[]): string {
  for (const want of preferred) if (available.includes(want)) return want
  const first = available[0]
  if (!first) throw new CliError('catalog has no roles even after scaffolding — cannot run the demo')
  return first
}

export async function cmdDemo(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { pool: 'boolean', live: 'boolean', tree: 'boolean', sizing: 'boolean' }, 'demo')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  if (args.bool('live')) {
    if (args.bool('sizing')) return demoLiveSizing(REPO_ROOT)
    return args.bool('tree') ? demoLiveTree(REPO_ROOT) : demoLive(REPO_ROOT)
  }
  if (args.bool('tree')) return demoTree()
  if (args.bool('pool')) return demoPool()

  // The demo may run in a fresh scratch dir with no maop.config.json.
  const { config, store } = openContext({ requireProject: false })
  try {
    const live = store.listTasks().filter((t) => !TERMINAL_STATES.includes(t.state))
    if (live.length > 0) {
      throw new CliError(
        `the shared record at ${config.dbPath} already has ${live.length} non-terminal task(s).\n` +
          `The demo only runs against a clean record. Try a scratch directory:\n` +
          `  mkdir -p /tmp/maop-demo && cd /tmp/maop-demo && ${MAOP_FROM_ANYWHERE} demo`
      )
    }

    console.log(bold('MAOP demo — three tasks through the full lifecycle (mock runner, in-process)'))
    console.log('')

    // 1. Catalog: scaffold if missing or empty, then pin every role so the
    //    dispatcher sees approved versions (principle 5).
    if (!existsSync(config.catalogDir)) {
      scaffoldDefaultCatalog(config.catalogDir)
      console.log(`scaffolded default catalog at ${config.catalogDir}`)
    }
    let catalog: Catalog = loadCatalog(config.catalogDir)
    if (catalog.listRoles().length === 0) {
      scaffoldDefaultCatalog(config.catalogDir)
      catalog = loadCatalog(config.catalogDir)
    }
    const roleNames = catalog.listRoles().map((r) => r.config.name)
    for (const role of catalog.listRoles()) {
      store.pinRole(role.config.name, role.version, DEMO_ACTOR)
    }
    console.log(`catalog roles: ${roleNames.join(', ')} ${dim('(all pinned by ' + DEMO_ACTOR + ')')}`)

    const researchRole = pickRole(roleNames, 'researcher', 'implementer')
    const implementRole = pickRole(roleNames, 'implementer', 'researcher')
    const verifyRole = pickRole(roleNames, 'verifier', implementRole)

    // 2. Create the three tasks.
    const criteriaA = ['Notes list at least three findings', 'Each finding names its source']
    const a = store.createTask(
      {
        title: 'Research notes',
        outcome: 'Concise research notes on the demo topic exist in the shared record.',
        owner: DEMO_ACTOR,
        role: researchRole,
        verifyRole,
        acceptanceCriteria: criteriaA,
        deliverable: 'The artifact the mock runner replays for this task',
        project: config.project,
        scope: mockScope(
          {
            status: 'delivered',
            artifact: {
              kind: 'text',
              summary: 'Research notes with three sourced findings',
              content:
                '1. Async handoffs beat live sessions for long work (guiding principles).\n' +
                '2. Claims need leases + fencing tokens (principle 8).\n' +
                '3. Verification must be a separate role (principle 7).',
            },
            checks: [{ name: 'notes-present', status: 'pass' }],
            evidence: 'mock research run',
          },
          criteriaA
        ),
      },
      DEMO_ACTOR
    )

    const criteriaB = ['Feature builds on the research notes', 'Checks recorded with the delivery']
    const b = store.createTask(
      {
        title: 'Implement feature',
        outcome: 'The feature described by the research notes is implemented on a task branch.',
        owner: DEMO_ACTOR,
        role: implementRole,
        verifyRole,
        acceptanceCriteria: criteriaB,
        deliverable: 'The artifact the mock runner replays for this task',
        deps: [a.id],
        project: config.project,
        scope: mockScope(
          {
            status: 'delivered',
            artifact: {
              // inline text: the mock has no repository, and a code delivery is now
              // verified at its real recorded commit, which a fabricated SHA cannot be
              kind: 'text',
              summary: 'Implemented the demo feature (mock)',
              content: 'Mock implementation notes: the feature as the research notes describe it.',
            },
            checks: [
              { name: 'build', status: 'pass' },
              { name: 'tests', status: 'pass' },
            ],
            evidence: 'mock implementation run',
          },
          criteriaB
        ),
      },
      DEMO_ACTOR
    )

    const criteriaC = ['Summary covers research and implementation', 'Owner receives the summary']
    const c = store.createTask(
      {
        title: 'Ship summary',
        outcome: 'A closing summary of the work is presented to the owner.',
        owner: DEMO_ACTOR,
        role: implementRole,
        verifyRole,
        acceptanceCriteria: criteriaC,
        deliverable: 'The artifact the mock runner replays for this task',
        deps: [b.id],
        requiresAck: true, // the one human touchpoint: presented until acked
        project: config.project,
        scope: mockScope(
          {
            status: 'delivered',
            artifact: {
              kind: 'text',
              summary: 'Shipping summary for the demo work',
              content: 'Research done, feature implemented and verified. Ready to close.',
            },
            checks: [{ name: 'summary-complete', status: 'pass' }],
            evidence: 'mock summary run',
          },
          criteriaC
        ),
      },
      DEMO_ACTOR
    )

    const labels = new Map<string, string>([
      [a.id, 'A'],
      [b.id, 'B'],
      [c.id, 'C'],
    ])
    console.log(`created  A ${a.id}  'Research notes' (${researchRole})`)
    console.log(`created  B ${b.id}  'Implement feature' (${implementRole}, depends on A)`)
    console.log(`created  C ${c.id}  'Ship summary' (${implementRole}, depends on B, requires ack)`)
    console.log('')

    // 3. Drive one orchestrator + two workers deterministically, tick by tick.
    //    Two workers, not one: claimNext's self-verify guard refuses to hand a
    //    verify claim to the agent that made the delivery, so the demo runs an
    //    executor and an independent verifier — which is also the honest shape.
    const orchestrator = new Orchestrator({ config, store, catalog })
    const executeRoles = [...new Set([...roleNames.filter((r) => r !== verifyRole), researchRole, implementRole])]
    const verifierRoles = [verifyRole]
    const worker = new Worker({
      config,
      store,
      catalog,
      roles: executeRoles,
      runner: 'mock',
      id: 'demo-worker',
      name: 'demo worker',
    })
    const verifier = new Worker({
      config,
      store,
      catalog,
      roles: verifierRoles,
      runner: 'mock',
      id: 'demo-verifier',
      name: 'demo verifier',
    })
    // run() normally registers the worker; the demo drives tick() directly,
    // so register here or the dispatcher records capability blockers.
    store.upsertWorker({ id: 'agent:demo-worker', name: 'demo worker', roles: executeRoles, runner: 'mock' })
    store.upsertWorker({ id: 'agent:demo-verifier', name: 'demo verifier', roles: verifierRoles, runner: 'mock' })

    let lastSeq = 0
    const drain = (): void => {
      for (const e of store.listEvents({ afterSeq: lastSeq, limit: 1000 })) {
        console.log(renderEvent(e, (taskId) => (taskId ? labels.get(taskId) ?? shortId(taskId) : '-')))
        if (e.seq > lastSeq) lastSeq = e.seq
      }
    }
    drain() // narrate creation first

    const decisionFirstSeen = new Map<string, number>()
    let acked = false
    let iterations = 0
    try {
      for (; iterations < MAX_ITERATIONS; iterations++) {
        orchestrator.tick()
        await worker.tick()
        await verifier.tick()

        // In real use these two moves happen in the dashboard's decision
        // inbox / task view; the demo plays the human after a short delay.
        for (const decision of store.listDecisions({ status: 'pending' })) {
          if (!decisionFirstSeen.has(decision.id)) decisionFirstSeen.set(decision.id, iterations)
          if (iterations - decisionFirstSeen.get(decision.id)! >= 2) {
            console.log(bold(`>> human approves in dashboard: '${decision.title}'`))
            store.resolveDecision(decision.id, 'approved', DEMO_ACTOR, 'auto-approved by maop demo')
          }
        }
        if (!acked && store.getTask(c.id)?.state === 'presented') {
          console.log(bold(`>> human acks in dashboard: 'Ship summary'`))
          store.acknowledgeTask(c.id, DEMO_ACTOR)
          acked = true
        }

        drain()
        const states = [a, b, c].map((t) => store.getTask(t.id)!.state)
        if (states.every((s) => TERMINAL_STATES.includes(s))) break
      }
    } finally {
      worker.stop()
      verifier.stop()
    }
    drain()

    // 4. Verdict.
    const finals = [a, b, c].map((t) => store.getTask(t.id)!)
    console.log('')
    console.log(
      table(
        ['task', 'id', 'state', 'title'],
        finals.map((t) => [labels.get(t.id)!, t.id, t.state, t.title])
      )
    )
    console.log('')
    if (finals.every((t) => t.state === 'done')) {
      console.log(
        bold('Demo complete: created -> routed -> executed -> delivered -> verified -> presented -> done') +
          dim(`  (${iterations + 1} ticks)`)
      )
      return 0
    }
    diagnose(store, finals, iterations)
    return 1
  } finally {
    store.close()
  }
}

// ---------------------------------------------------------------------------
// maop demo --pool: the zero-workers proof
// ---------------------------------------------------------------------------

const POOL_DEADLINE_MS = 90_000
const POOL_IDLE_STOP_MS = 5000
/** The pool demo runs in a named project: planned jobs must inherit it, and only its own pool serves it. */
const POOL_PROJECT = 'pool-demo'
const POOL_LOOP_MS = 120
/** Mock work duration for the two independent jobs, long enough that both are observably executing at once. */
const PARALLEL_JOB_MS = 4000

type PlanChildInput = TaskSpecInput & Partial<Pick<PlanChild, 'key' | 'dependsOn'>>

/** mockScope plus the mock runner's delay knob. */
function pooledScope(execute: WorkerOutcome, criteria: string[], delayMs?: number): Record<string, unknown> {
  const scope = mockScope(execute, criteria)
  if (delayMs !== undefined) (scope['mock'] as Record<string, unknown>)['delayMs'] = delayMs
  return scope
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * One released PRD-style task, an EMPTY worker pool, maxWorkers 2, mock
 * runner. MAOP does the rest: the pool starts a worker for the planner, the
 * plan fans out into three jobs, the pool adds a second worker as demand
 * grows, the two independent jobs run in parallel on REAL spawned worker
 * processes, the dependent job waits, and every delivery is verified by a
 * different worker. The demo drives orchestrator.tick() and pool.tick() on
 * its own loop (deterministic, inspectable) while the pool's child processes
 * poll the shared record exactly as they would in production.
 */
async function demoPool(): Promise<number> {
  const { config: baseConfig, store } = openContext({ requireProject: false })
  // In-memory override only — the on-disk config (if any) is not touched.
  const config: MaopConfig = {
    ...baseConfig,
    project: POOL_PROJECT,
    pool: { enabled: true, maxWorkers: 2, runner: 'mock', roles: 'all', idleStopMs: POOL_IDLE_STOP_MS, pollMs: 200 },
  }
  let pool: WorkerPool | undefined
  try {
    const live = store.listTasks().filter((t) => !TERMINAL_STATES.includes(t.state))
    if (live.length > 0) {
      throw new CliError(
        `the shared record at ${config.dbPath} already has ${live.length} non-terminal task(s).\n` +
          `The demo only runs against a clean record. Try a scratch directory:\n` +
          `  mkdir -p /tmp/maop-pool-demo && cd /tmp/maop-pool-demo && ${MAOP_FROM_ANYWHERE} demo --pool`
      )
    }

    console.log(bold('MAOP pool demo — one released PRD, zero hand-started workers (mock runner)'))
    console.log(dim(`pool: enabled, maxWorkers=2, runner=mock, idleStopMs=${POOL_IDLE_STOP_MS}, pollMs=200, project=${POOL_PROJECT} (in-memory override)`))
    console.log('')

    // Catalog: scaffold if missing/empty, pin every role (same as the classic demo).
    if (!existsSync(config.catalogDir)) {
      scaffoldDefaultCatalog(config.catalogDir)
      console.log(`scaffolded default catalog at ${config.catalogDir}`)
    }
    let catalog: Catalog = loadCatalog(config.catalogDir)
    if (catalog.listRoles().length === 0) {
      scaffoldDefaultCatalog(config.catalogDir)
      catalog = loadCatalog(config.catalogDir)
    }
    const roleNames = catalog.listRoles().map((r) => r.config.name)
    if (!roleNames.includes('planner')) {
      throw new CliError(`the catalog at ${config.catalogDir} has no 'planner' role — the pool demo routes a role-less task through planning`)
    }
    for (const role of catalog.listRoles()) {
      store.pinRole(role.config.name, role.version, DEMO_ACTOR)
    }
    console.log(`catalog roles: ${roleNames.join(', ')} ${dim('(all pinned by ' + DEMO_ACTOR + ')')}`)

    const researchRole = pickRole(roleNames, 'researcher', 'implementer')
    const implementRole = pickRole(roleNames, 'implementer', 'researcher')
    const verifyRole = pickRole(roleNames, 'verifier', implementRole)

    // The plan the mock planner will deliver: A research + B implement are
    // independent (runnable in parallel); C integrates and depends on BOTH,
    // named by their plan-local keys.
    const criteriaA = ['Notes list at least three findings', 'Each finding names its source']
    const childA: PlanChildInput = {
      key: 'research',
      title: 'Research the demo PRD',
      outcome: 'Concise research notes on the demo PRD exist in the shared record.',
      owner: DEMO_ACTOR,
      role: researchRole,
      verifyRole,
      acceptanceCriteria: criteriaA,
      deliverable: 'The artifact the mock runner replays for this task',
      scope: pooledScope(
        {
          status: 'delivered',
          artifact: {
            kind: 'text',
            summary: 'Research notes with three sourced findings',
            content:
              '1. Zero-worker start: the pool brings workers online on demand (this demo).\n' +
              '2. Claims need leases + fencing tokens (principle 8).\n' +
              '3. Verification must be a separate role (principle 7).',
          },
          checks: [{ name: 'notes-present', status: 'pass' }],
          evidence: 'mock research run',
        },
        criteriaA,
        PARALLEL_JOB_MS
      ),
    }
    const criteriaB = ['Feature compiles against the PRD', 'Checks recorded with the delivery']
    const childB: PlanChildInput = {
      key: 'feature',
      title: 'Implement the feature',
      outcome: 'The feature described by the PRD is implemented on a task branch.',
      owner: DEMO_ACTOR,
      role: implementRole,
      verifyRole,
      acceptanceCriteria: criteriaB,
      deliverable: 'The artifact the mock runner replays for this task',
      scope: pooledScope(
        {
          status: 'delivered',
          artifact: {
            // inline text: the mock has no repository, and a code delivery is now
            // verified at its real recorded commit, which a fabricated SHA cannot be
            kind: 'text',
            summary: 'Implemented the PRD feature (mock)',
            content: 'Mock implementation notes: the feature as the research notes describe it.',
          },
          checks: [
            { name: 'build', status: 'pass' },
            { name: 'tests', status: 'pass' },
          ],
          evidence: 'mock implementation run',
        },
        criteriaB,
        PARALLEL_JOB_MS
      ),
    }
    const criteriaC = ['Integration builds on research and feature', 'Checks recorded with the delivery']
    const childC: PlanChildInput = {
      key: 'integrate',
      dependsOn: ['research', 'feature'],
      title: 'Integrate research and feature',
      outcome: 'Research findings and the implemented feature are integrated and documented.',
      owner: DEMO_ACTOR,
      role: implementRole,
      verifyRole,
      acceptanceCriteria: criteriaC,
      deliverable: 'The artifact the mock runner replays for this task',
      scope: pooledScope(
        {
          status: 'delivered',
          artifact: {
            kind: 'text',
            summary: 'Integration notes tying the research to the implemented feature',
            content: 'Feature matches findings 1-3; integration checks pass.',
          },
          checks: [{ name: 'integration', status: 'pass' }],
          evidence: 'mock integration run',
        },
        criteriaC
      ),
    }

    const parentCriteria = ['All planned child tasks are done', 'Closing summary presented to the owner']
    const planOutcome: WorkerOutcome = {
      status: 'delivered',
      artifact: {
        kind: 'text',
        summary: 'Decomposition plan: research + implement in parallel, then integrate',
        content:
          'A: research the PRD. B: implement the feature (independent of A — run in parallel). ' +
          'C: integrate, after BOTH A and B. Parent becomes the closing summary.',
      },
      plan: {
        assessment: { size: 'flat', rationale: 'Research and implementation are independent and specifiable now; integration needs both.' },
        parent: { mode: 'combine', role: implementRole }, // the parent closes out as an implement-role task
        role: implementRole,
        children: [childA, childB, childC],
        notes: 'Two independent jobs, one dependent job; parent summarizes after all three.',
      },
      evidence: 'mock planning run',
    }
    const parentScope = mockScope(
      {
        status: 'delivered',
        artifact: {
          kind: 'text',
          summary: 'Closing summary for the demo PRD',
          content: 'Planned, researched, implemented in parallel, integrated, independently verified. Ready to close.',
        },
        checks: [{ name: 'summary-complete', status: 'pass' }],
        evidence: 'mock summary run',
      },
      parentCriteria
    )
    ;(parentScope['mock'] as Record<string, unknown>)['plan'] = planOutcome

    // Release the PRD: a complete, role-less task — exactly what
    // `maop intake <prd> --dispatch` creates. No workers exist yet.
    const parent = store.createTask(
      {
        title: 'Ship the demo PRD',
        outcome: 'The demo PRD is planned, built in parallel, independently verified, and summarized to the owner.',
        owner: DEMO_ACTOR,
        verifyRole,
        acceptanceCriteria: parentCriteria,
        deliverable: 'The artifact the mock runner replays for this task',
        requiresAck: true, // the one human touchpoint: presented until acked
        project: config.project,
        scope: parentScope,
      },
      DEMO_ACTOR
    )
    console.log(`released P ${parent.id}  'Ship the demo PRD' ${dim('(role-less → planner; workers online: 0)')}`)
    console.log('')

    const labels = new Map<string, string>([[parent.id, 'P']])
    let lastSeq = 0
    const drain = (): void => {
      for (const e of store.listEvents({ afterSeq: lastSeq, limit: 1000 })) {
        console.log(renderEvent(e, (taskId) => (taskId ? labels.get(taskId) ?? shortId(taskId) : '-')))
        if (e.seq > lastSeq) lastSeq = e.seq
      }
    }
    drain()

    const orchestrator = new Orchestrator({ config, store, catalog })
    pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT })

    const started = Date.now()
    const decisionFirstSeen = new Map<string, number>()
    let acked = false
    let ticks = 0
    let allDone = false
    const jobTitles = [childA, childB, childC].map((c) => c.title)
    const jobIds = (): string[] => {
      const kids = store.listTasks({ parentId: parent.id })
      return jobTitles.flatMap((title) => kids.find((k) => k.title === title)?.id ?? [])
    }
    // no stop() before the verdict: done means every task is closed AND every
    // worker the pool started has exited by itself
    const workersGone = (): boolean => pool!.status().managed.length === 0

    while (Date.now() - started < POOL_DEADLINE_MS) {
      ticks += 1
      orchestrator.tick()
      pool.tick()
      jobIds().forEach((id, i) => labels.set(id, 'ABC'[i]!))

      // Human touchpoints (dashboard in real use; the demo plays the human).
      for (const decision of store.listDecisions({ status: 'pending' })) {
        if (!decisionFirstSeen.has(decision.id)) decisionFirstSeen.set(decision.id, ticks)
        if (ticks - decisionFirstSeen.get(decision.id)! >= 2) {
          console.log(bold(`>> human approves in dashboard: '${decision.title}'`))
          store.resolveDecision(decision.id, 'approved', DEMO_ACTOR, 'auto-approved by maop demo --pool')
        }
      }
      if (!acked && store.getTask(parent.id)?.state === 'presented') {
        console.log(bold(`>> human acks in dashboard: 'Ship the demo PRD'`))
        store.acknowledgeTask(parent.id, DEMO_ACTOR)
        acked = true
      }

      drain()

      const ids = [parent.id, ...jobIds()]
      if (ids.length === 4 && ids.every((id) => TERMINAL_STATES.includes(store.getTask(id)!.state)) && workersGone()) {
        allDone = true
        break
      }
      await sleepMs(POOL_LOOP_MS)
    }

    // Judge BEFORE pool.stop(): from here on a worker exit is no longer its own.
    const app = createApp({ config, store, catalog })
    const checks = await evaluatePoolRun(store, parent.id, {
      fetchPath: async (path) => app.request(path),
      expected: [childA, childB, childC].map((c) => ({ name: c.title, pattern: new RegExp(`^${c.title}$`, 'm') })),
    })
    // AWAIT the drain before the store closes, so no child-exit audit write can
    // land on a closed store (a no-op after a clean run: no children are left).
    await pool.stop({ graceMs: 5000 })
    drain()

    const elapsed = ((Date.now() - started) / 1000).toFixed(1)
    const finals = [parent.id, ...jobIds()].map((id) => store.getTask(id)!)

    // Pool lifecycle summary straight from the audit log (task_id null rows).
    const poolEvents = store.listEvents({ limit: 1000 }).filter((e) => e.type.startsWith('pool.'))
    console.log('')
    console.log(bold('Pool events (global audit rows):'))
    for (const e of poolEvents) console.log(`  ${renderEvent(e, () => '-')}`)

    if (!allDone) {
      diagnosePool(store, finals, pool, ticks, elapsed)
      return 1
    }

    // Who did what, from the runs table — and the independence assertion.
    console.log('')
    console.log(bold('Executed vs verified (from the runs table):'))
    for (const t of finals) {
      const runs = store.listRuns({ taskId: t.id })
      const planned = runs.find((r) => r.step === 'execute' && r.transition === 'planned')
      const executed = runs.find((r) => r.step === 'execute' && r.transition === 'delivered')
      const verified = runs.find((r) => r.step === 'verify' && r.transition === 'verified')
      const parts: string[] = []
      if (planned) parts.push(`planned by ${planned.agentId}`)
      parts.push(`executed by ${executed?.agentId ?? '?'}`)
      parts.push(`verified by ${verified?.agentId ?? '?'}`)
      console.log(`  ${labels.get(t.id) ?? shortId(t.id)}  ${parts.join(', ')}`)
    }

    console.log('')
    console.log(bold('Pass criteria (read from the shared record):'))
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : bold('FAIL')}  ${c.id.padEnd(20)} ${c.detail}`)

    console.log('')
    console.log(
      table(
        ['task', 'id', 'state', 'title'],
        finals.map((t) => [labels.get(t.id) ?? '?', t.id, t.state, t.title])
      )
    )
    console.log('')
    if (checks.every((c) => c.ok)) {
      console.log(
        bold('Pool demo complete: released PRD -> pool-started planner -> fan-out -> parallel execution -> independent verification -> done -> workers exited') +
          dim(`  (${ticks} ticks, ${elapsed}s, 0 hand-started workers)`)
      )
      return 0
    }
    diagnosePool(store, finals, pool, ticks, elapsed)
    return 1
  } finally {
    await pool?.stop() // no-op when already stopped; drains before the store closes
    store.close()
  }
}

// ---------------------------------------------------------------------------
// maop demo --tree: one oversized PRD, planned at two levels
// ---------------------------------------------------------------------------

const TREE_PROJECT = 'tree-demo'

/** Print a work tree as an indented outline (the PRD workflow map's content, in a terminal). */
export function printTree(node: WorkTreeNode, indent = ''): void {
  const t = node.task
  const bits = [
    t.state,
    t.role ?? null,
    t.closing ? `closes by ${t.closing}` : null,
    node.plan ? `${node.plan.size} plan` : null,
    node.verified ? `verified ${node.verified.href}` : null,
  ].filter(Boolean)
  console.log(`${indent}${t.kind === 'root' ? 'PRD' : t.kind.padEnd(5)} ${t.title}  ${dim(bits.join(' · '))}`)
  for (const c of node.children) printTree(c, indent + '    ')
}

async function demoTree(): Promise<number> {
  const { config: baseConfig, store } = openContext({ requireProject: false })
  const config: MaopConfig = {
    ...baseConfig,
    project: TREE_PROJECT,
    pool: { enabled: true, maxWorkers: 2, runner: 'mock', roles: 'all', idleStopMs: POOL_IDLE_STOP_MS, pollMs: 200 },
  }
  let pool: WorkerPool | undefined
  try {
    if (store.listTasks().some((t) => !TERMINAL_STATES.includes(t.state))) {
      throw new CliError(`the shared record at ${config.dbPath} already has non-terminal tasks; run the demo in an empty directory`)
    }
    console.log(bold('MAOP tree demo — one oversized PRD, two planning levels, zero hand-started workers (mock runner)'))
    console.log(dim(`project=${TREE_PROJECT}, pool maxWorkers=2, planning limits ${JSON.stringify(config.planning)}`))
    if (!existsSync(config.catalogDir)) scaffoldDefaultCatalog(config.catalogDir)
    let catalog: Catalog = loadCatalog(config.catalogDir)
    if (catalog.listRoles().length === 0) {
      scaffoldDefaultCatalog(config.catalogDir)
      catalog = loadCatalog(config.catalogDir)
    }
    const implementer = pickRole(catalog.listRoles().map((r) => r.config.name), 'implementer')
    const scope = (notes: string, mock: Record<string, unknown> = {}) => ({ notes, mock })
    const job = (key: string, title: string, criteria: (string | { ref: string })[], extra: Record<string, unknown> = {}) => ({
      key,
      kind: 'task' as const,
      title,
      outcome: `${title}: done as the PRD describes.`,
      owner: DEMO_ACTOR,
      role: implementer,
      deliverable: `${title} notes as Markdown text`,
      acceptanceCriteria: criteria,
      scope: scope('Mock work for the tree demo', { delayMs: PARALLEL_JOB_MS }),
      ...extra,
    })
    const uploadPlan: WorkerOutcome = {
      status: 'delivered',
      plan: {
        assessment: { size: 'flat', rationale: 'Resuming transfers and making video playable are both specifiable now and independent.' },
        parent: { mode: 'assemble' },
        children: [
          job('resume', 'Resume interrupted transfers', ['An interrupted upload resumes without restarting']),
          job('playable', 'Make video playable', ['An uploaded video plays in the coach view']),
        ],
      },
    }
    const rootPlan: WorkerOutcome = {
      status: 'delivered',
      plan: {
        assessment: { size: 'oversized', rationale: 'Video upload needs its own plan before its tasks can be specified; the rest is executable now.' },
        parent: { mode: 'assemble' },
        children: [
          {
            key: 'upload',
            kind: 'brief',
            title: 'Video upload',
            outcome: 'Athletes can upload video reliably and it is playable.',
            owner: DEMO_ACTOR,
            acceptanceCriteria: [{ ref: 'AC-1' }],
            requirements: ['AC-1'],
            scope: scope('The upload path only', { plan: uploadPlan }),
          },
          job('privacy', 'Privacy notice', ['The notice says who can see a video'], { requirements: ['AC-3'] }),
          job('coach', 'Coach feedback', [{ ref: 'AC-2' }], { dependsOn: ['upload'], requirements: ['AC-2'], scope: scope('Feedback on shared video only') }),
        ],
      },
    }
    const root = store.createTask(
      {
        title: 'Launch athlete video feedback',
        outcome: 'Athletes upload video, coaches give feedback on it, and the privacy terms are clear.',
        owner: DEMO_ACTOR,
        project: TREE_PROJECT,
        deliverable: 'The verified launch work, assembled',
        acceptanceCriteria: ['Athletes can upload video that plays', 'Coaches can give feedback on shared video', 'Privacy terms are stated'],
        scope: scope('The launch described in this PRD', { plan: rootPlan }),
      },
      DEMO_ACTOR
    )
    console.log(`released ${root.id} '${root.title}' ${dim('(role-less -> planner; workers online: 0)')}\n`)

    const orchestrator = new Orchestrator({ config, store, catalog })
    pool = new WorkerPool({ config, store, catalog, repoRoot: REPO_ROOT })
    const started = Date.now()
    let lastSeq = 0
    const drain = () => {
      for (const e of store.listEvents({ afterSeq: lastSeq, limit: 1000 })) {
        if (e.type.startsWith('task.state') || e.type.startsWith('pool.') || e.type === 'delivery.recorded' || e.type === 'verification.recorded') {
          console.log(renderEvent(e, (id) => (id ? store.getTask(id)?.title.slice(0, 22) ?? shortId(id) : '-')))
        }
        lastSeq = e.seq
      }
    }
    let done = false
    while (Date.now() - started < POOL_DEADLINE_MS) {
      orchestrator.tick()
      pool.tick()
      drain()
      if (store.getTask(root.id)!.state === 'done' && pool.status().managed.length === 0) {
        done = true
        break
      }
      await sleepMs(POOL_LOOP_MS)
    }
    const app = createApp({ config, store, catalog })
    const checks = await evaluateTreeRun(store, root.id, { fetchPath: async (p) => app.request(p), expected: [], minDepth: 1 })
    await pool.stop({ graceMs: 5000 })
    drain()
    console.log('')
    console.log(bold('Work tree (GET /api/tasks/:id/tree — the dashboard PRD workflow map):'))
    printTree(workTree(store, root.id))
    console.log('')
    console.log(bold('Pass criteria (read from the shared record):'))
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : bold('FAIL')}  ${c.id.padEnd(20)} ${c.detail}`)
    const elapsed = ((Date.now() - started) / 1000).toFixed(1)
    if (done && checks.every((c) => c.ok)) {
      console.log(bold(`\nTree demo complete: oversized PRD -> second planning pass -> parallel work -> dependency wait -> independent closure`) + dim(`  (${elapsed}s)`))
      return 0
    }
    process.stderr.write(`maop demo --tree: FAILED after ${elapsed}s${done ? '' : ' (did not finish)'}\n`)
    for (const t of [store.getTask(root.id)!, ...store.descendants(root.id)]) {
      if (t.state !== 'done') process.stderr.write(`  ${t.id} '${t.title}' is ${t.state}${t.blockedReason ? ` — ${t.blockedReason}` : ''}\n`)
    }
    return 1
  } finally {
    await pool?.stop()
    store.close()
  }
}

function diagnosePool(store: Store, finals: Task[], pool: WorkerPool, ticks: number, elapsed: string): void {
  process.stderr.write(`maop demo --pool: did not finish cleanly after ${ticks} ticks (${elapsed}s)\n`)
  for (const t of finals) {
    const why = t.blockedReason ? ` — ${t.blockedReason}` : ''
    process.stderr.write(`  ${t.id} '${t.title}' is ${t.state}${why} (attempts ${t.attempts}/${t.maxAttempts})\n`)
  }
  const status = pool.status()
  process.stderr.write(`  pool: managed=${status.managed.length}/${status.maxWorkers} runner=${status.runner} blocked=${status.blocked ?? 'no'}\n`)
  for (const w of store.listWorkers()) {
    process.stderr.write(`  worker ${w.id} [${w.status}] roles=${w.roles.join(',')} runner=${w.runner} heartbeat=${w.heartbeatAt}\n`)
  }
  const pending = store.listDecisions({ status: 'pending' })
  if (pending.length > 0) {
    process.stderr.write(`  ${pending.length} decision(s) still pending — see 'npm run maop decisions'\n`)
  }
  process.stderr.write(`  inspect with 'npm run maop task show <id>' and 'npm run maop events'\n`)
}

function diagnose(store: Store, finals: Task[], iterations: number): void {
  process.stderr.write(`maop demo: not all tasks reached 'done' within ${Math.min(iterations + 1, MAX_ITERATIONS)} ticks\n`)
  for (const t of finals) {
    if (t.state === 'done') continue
    const why = t.blockedReason ? ` — ${t.blockedReason}` : ''
    process.stderr.write(`  ${t.id} '${t.title}' is ${t.state}${why} (attempts ${t.attempts}/${t.maxAttempts})\n`)
  }
  const pending = store.listDecisions({ status: 'pending' })
  if (pending.length > 0) {
    process.stderr.write(`  ${pending.length} decision(s) still pending — see 'npm run maop decisions'\n`)
  }
  process.stderr.write(`  inspect with 'npm run maop task show <id>' and 'npm run maop events'\n`)
}
