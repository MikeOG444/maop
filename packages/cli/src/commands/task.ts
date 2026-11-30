import {
  HandoffAuthorityError,
  TASK_STATES,
  type Task,
  type TaskScope,
  type TaskSpecInput,
  type TaskState,
} from '@maop/core'
import { CliError, parseArgs, type Args } from '../args.ts'
import { asActor, openContext, readJsonFile, rethrowValidation, type CliContext } from '../context.ts'
import { taskRelease } from './release.ts'
import { age, bold, dim, field, hhmmss, renderEvent, table, truncate } from '../output.ts'

const HELP = `${bold('maop task')} — create and manage tasks in the shared record

Usage:
  maop task create --title T --outcome O --owner X [options]
  maop task create --file spec.json [flag overrides]
  maop task list [--state a,b] [--project p] [--json]
  maop task show <id> [--json]
  maop task cancel <id> --reason R [--by name]
  maop task ack <id> [--by name]
  maop task revise <id> --file patch.json --reason R [--by name]
  maop task release <id> [--dry-run]
      Release a parked draft PRD: shows the target and pins the base.
  maop task replan <id> --reason R [--by name]
      Send a planned task back to planning, keeping its work tree (after a
      planning stop, or to add missing work).
  maop task rework <child-id> [--by name]
      After an integration conflict: replace that verified child with a new
      task (same spec) that starts from the other conflicting children's
      verified commits; the parent integrates the replacement.
  maop task confirm-criteria <id> --criterion C [--criterion C…] [--by owner]
      The owner records acceptance criteria on a criteria-only revision,
      keeping claims, checkpoints and saved output (legacy work).

Create options:
  --title T            Task title (required unless --file provides it)
  --outcome O          What done means, in prose
  --owner X            Accountable owner, e.g. human:mike (bare names get human:)
  --role r             Role from the catalog; omit to route through planning
  --criterion c        Acceptance criterion (repeatable)
  --dep id             Dependency task id (repeatable)
  --priority n         Higher runs first (default 0)
  --max-attempts n     Retry budget (default 3)
  --requires-ack       Stay 'presented' until the owner acknowledges
  --repo url           Scope: git repository
  --branch b           Scope: git branch
  --project p          Project name (default from config)
  --file spec.json     TaskSpecInput JSON; explicit flags override its fields

A task missing outcome or owner parks in 'intake' until revised.`

export async function cmdTask(argv: string[]): Promise<number> {
  const sub = argv[0]
  const rest = argv.slice(1)
  switch (sub) {
    case 'create':
      return taskCreate(rest)
    case 'list':
      return taskList(rest)
    case 'replan':
      return taskReplan(rest)
    case 'rework':
      return taskRework(rest)
    case 'confirm-criteria':
      return taskConfirmCriteria(rest)
    case 'show':
      return taskShow(rest)
    case 'cancel':
      return taskCancel(rest)
    case 'ack':
      return taskAck(rest)
    case 'revise':
      return taskRevise(rest)
    case 'release':
      return taskRelease(rest)
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP)
      return sub === undefined ? 1 : 0
    default:
      throw new CliError(`unknown subcommand 'task ${sub}' (try 'maop task --help')`)
  }
}

// -- create -----------------------------------------------------------------

function buildSpecFromArgs(args: Args, base: Partial<TaskSpecInput>): Partial<TaskSpecInput> {
  const spec: Partial<TaskSpecInput> = { ...base }
  const title = args.str('title')
  if (title !== undefined) spec.title = title
  const outcome = args.str('outcome')
  if (outcome !== undefined) spec.outcome = outcome
  const owner = args.str('owner')
  if (owner !== undefined) spec.owner = asActor(owner)
  const role = args.str('role')
  if (role !== undefined) spec.role = role
  if (args.list('criterion').length > 0) spec.acceptanceCriteria = args.list('criterion')
  const deliverable = args.str('deliverable')
  if (deliverable !== undefined) spec.deliverable = deliverable
  if (args.list('dep').length > 0) spec.deps = args.list('dep')
  const priority = args.int('priority')
  if (priority !== undefined) spec.priority = priority
  const maxAttempts = args.int('max-attempts')
  if (maxAttempts !== undefined) spec.maxAttempts = maxAttempts
  if (args.has('requires-ack')) spec.requiresAck = args.bool('requires-ack')
  const project = args.str('project')
  if (project !== undefined) spec.project = project
  const repo = args.str('repo')
  const branch = args.str('branch')
  const scopeNotes = args.str('scope')
  if (repo !== undefined || branch !== undefined || scopeNotes !== undefined) {
    const scope: TaskScope = { ...((spec.scope as TaskScope | undefined) ?? {}) }
    if (repo !== undefined) scope.repo = repo
    if (branch !== undefined) scope.branch = branch
    if (scopeNotes !== undefined) scope.notes = scopeNotes
    spec.scope = scope
  }
  return spec
}

async function taskCreate(argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    {
      title: 'string',
      outcome: 'string',
      owner: 'string',
      role: 'string',
      criterion: 'list',
      deliverable: 'string',
      scope: 'string',
      dep: 'list',
      priority: 'number',
      'max-attempts': 'number',
      'requires-ack': 'boolean',
      repo: 'string',
      branch: 'string',
      project: 'string',
      file: 'string',
      by: 'string',
    },
    'task create'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }

  let base: Partial<TaskSpecInput> = {}
  const file = args.str('file')
  if (file) {
    const parsed = readJsonFile(file)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliError(`${file} must contain a TaskSpecInput JSON object`)
    }
    base = parsed as Partial<TaskSpecInput>
  }
  const spec = buildSpecFromArgs(args, base)
  if (!spec.title || spec.title.trim() === '') {
    throw new CliError(`'maop task create' needs --title (or a title in --file)`)
  }

  const { config, store } = openContext()
  try {
    if (spec.project === undefined) spec.project = config.project
    const actor = asActor(args.str('by') ?? spec.owner)
    let task: Task
    try {
      task = store.createTask(spec as TaskSpecInput, actor)
    } catch (err) {
      rethrowValidation(err, 'task spec')
    }
    console.log(`created ${bold(task.id)} (${task.state})`)
    if (task.state === 'intake') {
      console.log(dim('  spec is incomplete (needs outcome and owner) — parked in intake until revised'))
    }
    return 0
  } finally {
    store.close()
  }
}

// -- list ---------------------------------------------------------------------

function parseStates(raw: string | undefined): TaskState[] | undefined {
  if (!raw) return undefined
  const states = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const s of states) {
    if (!(TASK_STATES as readonly string[]).includes(s)) {
      throw new CliError(`unknown state '${s}' (states: ${TASK_STATES.join(', ')})`)
    }
  }
  return states as TaskState[]
}

async function taskList(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { state: 'string', project: 'string', json: 'boolean' }, 'task list')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { store } = openContext()
  try {
    const tasks = store.listTasks({ state: parseStates(args.str('state')), project: args.str('project') })
    if (args.bool('json')) {
      console.log(JSON.stringify(tasks, null, 2))
      return 0
    }
    if (tasks.length === 0) {
      console.log('no tasks')
      return 0
    }
    const rows = tasks.map((t) => [
      t.id,
      t.state,
      t.role ?? '-',
      `${t.attempts}/${t.maxAttempts}`,
      truncate(t.title, 44),
      age(t.createdAt),
    ])
    console.log(table(['id', 'state', 'role', 'att', 'title', 'age'], rows))
    return 0
  } finally {
    store.close()
  }
}

// -- show ---------------------------------------------------------------------

function requireTask(ctx: CliContext, id: string): Task {
  const task = ctx.store.getTask(id)
  if (!task) throw new CliError(`no task with id '${id}'`)
  return task
}

async function taskShow(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { json: 'boolean' }, 'task show')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop task show <id>`)

  const ctx = openContext()
  const { store } = ctx
  try {
    const task = requireTask(ctx, id)
    const claims = store.listClaims(task.id)
    const deliveries = store.listDeliveries(task.id)
    const verifications = store.listVerifications(task.id)
    const decisions = store.listDecisions({ taskId: task.id })
    const events = store.listEvents({ taskId: task.id, limit: 20 })
    const deps = task.deps.map((depId) => ({ id: depId, task: store.getTask(depId) }))

    if (args.bool('json')) {
      console.log(JSON.stringify({ task, deps, claims, deliveries, verifications, decisions, events }, null, 2))
      return 0
    }

    console.log(`${bold(task.id)}  revision ${task.revision}`)
    console.log(field('Title', task.title))
    console.log(field('State', bold(task.state) + (task.blockedReason ? dim(`  (${task.blockedReason})`) : '')))
    console.log(field('Owner', task.owner || dim('(none)')))
    console.log(field('Role', `${task.role ?? dim('(unrouted)')}  verify: ${task.verifyRole}`))
    console.log(field('Project', task.project))
    console.log(field('Priority', `${task.priority}   attempts ${task.attempts}/${task.maxAttempts}`))
    console.log(field('Requires ack', task.requiresAck ? 'yes' : 'no'))
    if (task.runAfter) console.log(field('Run after', `${task.runAfter} (${age(task.runAfter)} ago)`))
    if (task.supersededBy) console.log(field('Superseded by', task.supersededBy))
    console.log(field('Created', `${task.createdAt} (${age(task.createdAt)} ago)`))
    console.log(field('Updated', `${task.updatedAt} (${age(task.updatedAt)} ago)`))
    console.log(field('Outcome', task.outcome || dim('(none)')))
    const scopeBits: string[] = []
    if (task.scope.repo) scopeBits.push(`repo=${task.scope.repo}`)
    if (task.scope.branch) scopeBits.push(`branch=${task.scope.branch}`)
    if (task.scope.paths?.length) scopeBits.push(`paths=${task.scope.paths.join(',')}`)
    if (scopeBits.length > 0) console.log(field('Scope', scopeBits.join('  ')))

    if (task.acceptanceCriteria.length > 0) {
      console.log(`\n${bold('Acceptance criteria')}`)
      task.acceptanceCriteria.forEach((c) => console.log(`  [${c.id}] ${c.text}${c.source ? dim(` (${c.source})`) : ''}`))
    }

    if (deps.length > 0) {
      console.log(`\n${bold('Dependencies')}`)
      for (const dep of deps) {
        if (dep.task) console.log(`  ${dep.id}  ${dep.task.state.padEnd(10)} ${truncate(dep.task.title, 50)}`)
        else console.log(`  ${dep.id}  ${dim('(missing)')}`)
      }
    }

    if (claims.length > 0) {
      console.log(`\n${bold('Claims')}`)
      for (const c of claims) {
        const roleAt = c.roleVersion ? `${c.role}@${c.roleVersion.slice(0, 8)}` : c.role
        console.log(
          `  ${c.step.padEnd(7)} attempt ${c.attempt}  ${c.agentId.padEnd(20)} ${roleAt.padEnd(22)} ${c.status.padEnd(
            9
          )} ${dim(`claimed ${age(c.claimedAt)} ago`)}`
        )
      }
    }

    if (deliveries.length > 0) {
      console.log(`\n${bold('Deliveries')}`)
      for (const d of deliveries) {
        const a = d.artifact
        const ref =
          a.kind === 'git'
            ? `git ${a.commit?.slice(0, 10) ?? '?'}${a.branch ? ` (${a.branch})` : ''}`
            : a.kind
        console.log(`  attempt ${d.attempt} by ${d.createdBy} ${dim(age(d.createdAt) + ' ago')}`)
        console.log(`    ${ref}: ${truncate(a.summary, 70)}`)
        for (const l of a.links ?? []) {
          console.log(`    includes ${bold(l.title)} ${dim(`${l.taskId} delivery ${l.deliveryId} (verified ${l.verificationId})`)}`)
          console.log(`      ${truncate(l.summary, 70)}`)
        }
        if (d.checks.length > 0) {
          console.log(`    checks: ${d.checks.map((c) => `${c.name}=${c.status}`).join('  ')}`)
        }
        if (d.unresolved.length > 0) {
          console.log(`    unresolved: ${d.unresolved.map((u) => truncate(u, 50)).join('; ')}`)
        }
      }
    }

    if (verifications.length > 0) {
      console.log(`\n${bold('Verifications')}`)
      for (const v of verifications) {
        console.log(`  ${bold(v.verdict)} by ${v.createdBy} ${dim(age(v.createdAt) + ' ago')}`)
        if (v.subject) {
          const ver = v.subject.commit ? `commit ${v.subject.commit}` : v.subject.contentSha256 ? `content ${v.subject.contentSha256.slice(0, 12)}` : v.subject.kind
          console.log(`    ${dim(`checked delivery ${v.subject.deliveryId} (attempt ${v.subject.attempt}, ${ver})`)}`)
        }
        for (const c of v.criteria) {
          const mark = c.status === 'pass' ? 'ok ' : c.status === 'fail' ? 'FAIL' : '?  '
          console.log(`    [${mark}] ${c.id ? `${c.id} ` : ''}${truncate(c.criterion, 60)}${c.evidence ? dim(` — ${truncate(c.evidence, 40)}`) : ''}`)
        }
        if (v.evidence) console.log(`    ${dim(truncate(v.evidence, 80))}`)
      }
    }

    if (decisions.length > 0) {
      console.log(`\n${bold('Decisions')}`)
      for (const d of decisions) {
        const resolved = d.decidedBy ? ` by ${d.decidedBy}${d.note ? ` — ${truncate(d.note, 40)}` : ''}` : ''
        console.log(`  ${d.id}  ${d.status.padEnd(8)} ${truncate(d.title, 50)}${dim(resolved)}`)
      }
    }

    if (events.length > 0) {
      console.log(`\n${bold(`Last ${events.length} events`)}`)
      for (const e of events) console.log(`  ${renderEvent(e)}`)
    }
    return 0
  } finally {
    store.close()
  }
}

// -- cancel / ack / revise ------------------------------------------------------

async function taskCancel(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { reason: 'string', by: 'string' }, 'task cancel')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop task cancel <id> --reason R`)
  const reason = args.require('reason')

  const ctx = openContext()
  try {
    requireTask(ctx, id)
    const task = ctx.store.cancelTask(id, asActor(args.str('by')), reason)
    if (!task) throw new CliError(`task ${id} is already terminal and cannot be canceled`)
    console.log(`canceled ${task.id} (${reason})`)
    return 0
  } finally {
    ctx.store.close()
  }
}

async function taskAck(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { by: 'string' }, 'task ack')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop task ack <id>`)

  const ctx = openContext()
  try {
    const current = requireTask(ctx, id)
    const task = ctx.store.acknowledgeTask(id, asActor(args.str('by')))
    if (!task) throw new CliError(`task ${id} is '${current.state}', not 'presented' — nothing to acknowledge`)
    console.log(`acknowledged ${task.id} → ${task.state}`)
    return 0
  } finally {
    ctx.store.close()
  }
}

async function taskRevise(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { file: 'string', reason: 'string', by: 'string' }, 'task revise')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop task revise <id> --file patch.json --reason R`)
  const file = args.require('file')
  const reason = args.require('reason')
  const parsed = readJsonFile(file)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`${file} must contain a JSON object with the spec fields to change`)
  }

  const ctx = openContext()
  try {
    requireTask(ctx, id)
    let task: Task | null
    try {
      task = ctx.store.reviseTask(id, parsed as Partial<TaskSpecInput>, reason, asActor(args.str('by')))
    } catch (err) {
      if (err instanceof HandoffAuthorityError) throw new CliError(err.message)
      rethrowValidation(err, 'task patch')
    }
    if (!task) throw new CliError(`task ${id} is terminal and cannot be revised`)
    console.log(`revised ${task.id} → revision ${task.revision} (${task.state})`)
    if (ctx.store.isDraft(task.id)) console.log(`  still a draft: release it to dispatch (maop task release ${task.id})`)
    return 0
  } finally {
    ctx.store.close()
  }
}

// -- confirm-criteria -----------------------------------------------------------

async function taskConfirmCriteria(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { criterion: 'list', by: 'string' }, 'task confirm-criteria')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  const criteria = args.list('criterion').map((c) => c.trim()).filter(Boolean)
  if (!id || criteria.length === 0) throw new CliError(`usage: maop task confirm-criteria <id> --criterion C [--criterion C…] [--by owner]`)
  const ctx = openContext()
  try {
    requireTask(ctx, id)
    let task: Task | null
    try {
      task = ctx.store.confirmCriteria(id, criteria, asActor(args.str('by')))
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err))
    }
    if (!task) throw new CliError(`task ${id} is terminal`)
    console.log(`confirmed ${task.acceptanceCriteria.length} criteria on ${task.id} → revision ${task.revision} (${task.state})`)
    return 0
  } finally {
    ctx.store.close()
  }
}

// -- rework ---------------------------------------------------------------------

async function taskRework(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { by: 'string' }, 'task rework')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop task rework <child-id> [--by name]`)
  const ctx = openContext()
  try {
    requireTask(ctx, id)
    let out
    try {
      out = ctx.store.git.reworkConflictChild(id, asActor(args.str('by')))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new CliError(`cannot rework: ${message}${message.startsWith('only the owner') ? ' (pass --by <owner>)' : ''}`)
    }
    console.log(`${out.superseded.id} superseded by ${out.replacement.id} ('${out.replacement.title}')`)
    console.log(`  it starts from the verified commits of: ${out.replacement.deps.join(', ') || '(none)'}`)
    console.log(`  ${out.parent.id} → ${out.parent.state}; it integrates the replacement once it is verified`)
    return 0
  } finally {
    ctx.store.close()
  }
}

// -- replan ---------------------------------------------------------------------

async function taskReplan(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { reason: 'string', by: 'string' }, 'task replan')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  const reason = args.str('reason')
  if (!id || !reason) throw new CliError(`usage: maop task replan <id> --reason R [--by name]`)
  const ctx = openContext()
  try {
    requireTask(ctx, id)
    const actor = asActor(args.str('by'))
    const refusal = ctx.store.replanRefusal(id, actor)
    if (refusal) throw new CliError(`cannot replan: ${refusal}${refusal.startsWith('only the owner') ? ' (pass --by <owner>)' : ''}`)
    const task = ctx.store.requestReplan(id, actor, reason)
    if (!task) throw new CliError(`task ${id} cannot be replanned`)
    console.log(`${task.id} → planning; the next plan reuses its existing children by key`)
    return 0
  } finally {
    ctx.store.close()
  }
}
