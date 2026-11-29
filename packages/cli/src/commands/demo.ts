import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TERMINAL_STATES, type Store, type Task, type WorkerOutcome } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { Orchestrator } from '@maop/orchestrator'
import { Worker } from '@maop/harness'
import { CliError, parseArgs } from '../args.ts'
import { openContext, type Catalog } from '../context.ts'
import { bold, dim, renderEvent, shortId, table } from '../output.ts'

const HELP = `${bold('maop demo')} — deterministic end-to-end proof, fully in-process

Usage: maop demo

Creates three tasks (A research → B implement → C ship, C requires a
human ack), then drives one orchestrator, one mock-runner executor and
an independent mock-runner verifier (claimNext refuses self-verification)
tick-by-tick through the full lifecycle:

  created → routed → executed → delivered → verified → presented → done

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
  return { mock: { execute, verify } }
}

function pickRole(available: string[], ...preferred: string[]): string {
  for (const want of preferred) if (available.includes(want)) return want
  const first = available[0]
  if (!first) throw new CliError('catalog has no roles even after scaffolding — cannot run the demo')
  return first
}

export async function cmdDemo(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'demo')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }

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
        deps: [a.id],
        project: config.project,
        scope: mockScope(
          {
            status: 'delivered',
            artifact: {
              kind: 'git',
              branch: 'task/demo-feature',
              commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
              summary: 'Implemented the demo feature on task/demo-feature',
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
