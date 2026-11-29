import type { Decision } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext } from '../context.ts'
import { age, bold, dim, table, truncate } from '../output.ts'

const DECISIONS_HELP = `${bold('maop decisions')} — the decision inbox (the only place humans are required)

Usage: maop decisions [--status pending|approved|denied]

Defaults to pending. Resolve with 'maop decide <id> approve|deny'.`

const DECIDE_HELP = `${bold('maop decide')} — resolve a pending decision

Usage: maop decide <id> approve|deny [--note n] [--by name]

Approving a decision resumes its task from awaiting_approval; denying
blocks it with the recorded reason.`

const STATUSES = ['pending', 'approved', 'denied'] as const

export async function cmdDecisions(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { status: 'string' }, 'decisions')
  if (args.helpRequested) {
    console.log(DECISIONS_HELP)
    return 0
  }
  const status = (args.str('status') ?? 'pending') as Decision['status']
  if (!(STATUSES as readonly string[]).includes(status)) {
    throw new CliError(`unknown status '${status}' (statuses: ${STATUSES.join(', ')})`)
  }

  const { store } = openContext()
  try {
    const decisions = store.listDecisions({ status })
    if (decisions.length === 0) {
      console.log(`no ${status} decisions`)
      return 0
    }
    const rows = decisions.map((d) => [d.id, d.kind, truncate(d.title, 44), d.taskId ?? '-', age(d.createdAt)])
    console.log(table(['id', 'kind', 'title', 'task', 'age'], rows))
    return 0
  } finally {
    store.close()
  }
}

export async function cmdDecide(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { note: 'string', by: 'string' }, 'decide')
  if (args.helpRequested) {
    console.log(DECIDE_HELP)
    return 0
  }
  const id = args.positionals[0]
  const verb = args.positionals[1]
  if (!id || !verb) throw new CliError(`usage: maop decide <id> approve|deny [--note n]`)
  if (verb !== 'approve' && verb !== 'deny') {
    throw new CliError(`decision verb must be 'approve' or 'deny', got '${verb}'`)
  }

  const { store } = openContext()
  try {
    const existing = store.getDecision(id)
    if (!existing) throw new CliError(`no decision with id '${id}'`)
    if (existing.status !== 'pending') {
      throw new CliError(`decision ${id} was already ${existing.status} by ${existing.decidedBy ?? 'unknown'}`)
    }
    const by = asActor(args.str('by'))
    const decision = store.resolveDecision(id, verb === 'approve' ? 'approved' : 'denied', by, args.str('note'))
    if (!decision) throw new CliError(`decision ${id} could not be resolved (already decided?)`)
    console.log(`${bold(decision.status)} ${decision.id} — ${truncate(decision.title, 60)} ${dim(`by ${by}`)}`)
    if (decision.note) console.log(`  note: ${decision.note}`)
    if (decision.taskId) {
      const task = store.getTask(decision.taskId)
      if (task) console.log(`  task ${task.id} → ${bold(task.state)}`)
    }
    return 0
  } finally {
    store.close()
  }
}
