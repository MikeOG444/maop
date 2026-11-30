import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { assessHandoff, describeGaps, versionedDocRef, type Criterion, type Task, type TaskSpecInput } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext, rethrowValidation } from '../context.ts'
import { bold, dim } from '../output.ts'

const HELP = `${bold('maop intake')} — bring a document (PRD, spec, notes) into MAOP as a task

Usage: maop intake <file> [options]

Options:
  --title T       Task title (default: first '# ' heading in the file, else the filename)
  --outcome O     What done means, in prose
  --owner X       Accountable owner, e.g. human:mike (bare names get human:)
  --criterion C   An observable acceptance criterion (repeatable). Added to the
                  criteria found in the document's "Acceptance criteria" or
                  "Acceptance checks" section, which are recorded as PRD-1, PRD-2…
  --scope S       What is in and out of bounds (default: the "Scope" section)
  --deliverable D The expected deliverable (default: the "Deliverables" or
                  "What to produce" section)
  --project p     Project name (default from config)
  --priority n    Higher runs first (default 0)
  --dispatch      Queue for planning now; without it the task parks in intake.
                  Refused unless the handoff is complete (title, outcome, owner,
                  acceptance criteria, scope): dispatch never sends an
                  underspecified task

The document does not need to be ready. Without --dispatch the task always
parks in 'intake' — a durable state the orchestrator never dispatches — even
when the spec is complete, until you release it (in chat via the maop-intake
skill, or with 'maop task revise': a complete revised spec leaves intake).
The file is copied into the state directory as the durable record and referenced
in the task's context; the original is untouched. See docs/intake.md.`

/**
 * First unindented '# ' heading outside fenced code blocks, or undefined.
 * Lines inside \`\`\` fences and indented lines (code or nested content) never count.
 */
export function extractH1(text: string): string | undefined {
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // Test before trimming: an indented '# ' is code or quotation, not the title.
    if (line.startsWith('# ')) return line.slice(2).trim()
  }
  return undefined
}

/** The body of each '## ' section, keyed by lower-cased heading, with the line each body starts after. */
function sections(text: string): Map<string, { line: number; body: string[] }> {
  const out = new Map<string, { line: number; body: string[] }>()
  let current: { line: number; body: string[] } | null = null
  let inFence = false
  text.split('\n').forEach((line, i) => {
    if (/^\s*```/.test(line)) inFence = !inFence
    const h = !inFence && /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      current = { line: i + 1, body: [] }
      out.set(h[1]!.replace(/\*\*/g, '').trim().toLowerCase(), current)
    } else if (/^#\s/.test(line) && !inFence) {
      current = null
    } else if (current) {
      ;(current as { body: string[] }).body.push(line)
    }
  })
  return out
}

function paragraph(sec: { body: string[] } | undefined): string {
  return (sec?.body ?? []).join('\n').trim().replace(/\n{2,}/g, '\n')
}

/**
 * The handoff a PRD records about itself: its acceptance criteria (list items
 * or table rows of an "Acceptance criteria" / "Acceptance checks" section,
 * recorded as PRD-n with the source line), its scope, and its deliverables.
 */
export function extractHandoff(text: string, docRef: string): { criteria: Criterion[]; scope: string; deliverable: string } {
  const secs = sections(text)
  const criteria: Criterion[] = []
  for (const name of ['acceptance criteria', 'acceptance checks']) {
    const sec = secs.get(name)
    if (!sec) continue
    sec.body.forEach((raw, k) => {
      const lineNo = sec.line + 1 + k
      const clean = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim()
      let item: string | null = null
      const li = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw)
      if (li) item = clean(li[1]!)
      else if (/^\s*\|/.test(raw) && !/^\s*\|[\s|:-]+\|\s*$/.test(raw)) {
        const cells = raw.trim().replace(/^\||\|$/g, '').split('|').map(clean)
        const header = sec.body.slice(0, k).every((l) => !/^\s*\|/.test(l))
        if (!header && cells.some(Boolean)) item = cells.length > 1 ? `${cells[0]}: ${cells.slice(1).join(' ')}` : cells[0]!
      }
      if (item) criteria.push({ id: `PRD-${criteria.length + 1}`, text: item, source: `${docRef}#L${lineNo}` })
    })
  }
  return {
    criteria,
    scope: paragraph(secs.get('scope')),
    deliverable: paragraph(secs.get('deliverables') ?? secs.get('deliverable') ?? secs.get('what to produce')),
  }
}

/** The two refinement paths, shown whenever a spec is not ready to dispatch. */
function refinementGuidance(taskId: string | undefined): string[] {
  const lines = [
    `  Two ways to finish the spec:`,
    `  1. Chat-first (best for raw docs): open this repo in Claude Code — the ${bold('maop-intake')}`,
    `     skill reads the doc, interviews you briefly, and dispatches when ready. See docs/intake.md.`,
  ]
  if (taskId) {
    lines.push(
      `  2. Direct: put the missing fields in a JSON patch and revise the task:`,
      dim(`       echo '{"outcome": "what done means", "owner": "human:you"}' > patch.json`),
      dim(`       maop task revise ${taskId} --file patch.json --reason "completed spec"`)
    )
  } else {
    lines.push(
      `  2. Direct: re-run with the missing flags (--outcome "..." --owner human:you),`,
      `     or drop --dispatch to park the task in 'intake' and finish it later.`
    )
  }
  return lines
}

export async function cmdIntake(argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    {
      title: 'string',
      outcome: 'string',
      owner: 'string',
      criterion: 'list',
      scope: 'string',
      deliverable: 'string',
      project: 'string',
      priority: 'number',
      dispatch: 'boolean',
    },
    'intake'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const file = args.positionals[0]
  if (!file) throw new CliError(`usage: maop intake <file> [--title T] [--outcome O] [--owner X] [--dispatch]`)

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new CliError(`cannot read file: ${file}`)
  }
  if (text.trim() === '') throw new CliError(`${file} is empty — nothing to intake`)

  const h1 = extractH1(text)
  const title = (args.str('title') ?? h1 ?? basename(file)).trim()
  const outcome = (args.str('outcome') ?? '').trim()
  const ownerFlag = args.str('owner')
  const owner = ownerFlag ? asActor(ownerFlag) : ''

  // The document's own criteria, scope and deliverables, pinned to the exact
  // content intake copies below (the hash is of these bytes).
  const bytes = readFileSync(file)
  const pending = extractHandoff(text, versionedDocRef('<copy>', bytes))
  const criteria = [...pending.criteria, ...args.list('criterion').map((c) => c.trim()).filter(Boolean)]
  const scope = (args.str('scope') ?? pending.scope).trim()
  const deliverable = (args.str('deliverable') ?? pending.deliverable).trim()
  const draft = {
    title,
    outcome,
    owner,
    deliverable,
    acceptanceCriteria: criteria.map((c, i) => (typeof c === 'string' ? { id: `AC-${i + 1}`, text: c, source: null } : c)),
    scope: scope ? { notes: scope } : {},
    context: [],
    deps: [],
  }
  const gaps = assessHandoff(draft, 'plan', { depExists: () => true })
  const missing = gaps.map((g) => g.field)

  if (args.bool('dispatch') && gaps.length > 0) {
    throw new CliError(
      [
        `--dispatch refused: ${describeGaps(gaps)} — dispatch never sends an underspecified task to the planner.`,
        '',
        ...refinementGuidance(undefined),
      ].join('\n')
    )
  }

  const { config, store } = openContext()
  try {
    // Copy the doc next to the db as the durable record; the original stays put.
    const docsDir = join(dirname(config.dbPath), 'docs')
    mkdirSync(docsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    const ext = extname(file)
    const slug = basename(file, ext).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'doc'
    let copyPath = join(docsDir, `${stamp}-${slug}${ext}`)
    for (let n = 2; existsSync(copyPath); n++) copyPath = join(docsDir, `${stamp}-${slug}-${n}${ext}`)
    copyFileSync(file, copyPath)
    // Absolute path on purpose: workers run in <workspacesDir>/<taskId>, not config.root,
    // and v0.2 is single-machine, so an absolute path is readable by every local worker.
    // Versioned: the reference names the exact bytes copied.
    const docRef = versionedDocRef(copyPath, bytes)
    const placeholder = versionedDocRef('<copy>', bytes)

    const spec: TaskSpecInput = {
      title,
      outcome,
      owner,
      deliverable,
      acceptanceCriteria: criteria.map((c) =>
        typeof c === 'string' ? c : { ...c, source: c.source?.replace(placeholder, docRef) ?? null }
      ),
      ...(scope ? { scope: { notes: scope } } : {}),
      project: args.str('project') ?? config.project,
      context: [docRef],
    }
    const priority = args.int('priority')
    if (priority !== undefined) spec.priority = priority

    let task: Task
    try {
      // Role omitted on purpose: decomposition belongs to the planner.
      // Without --dispatch the task always parks in 'intake' (hold), even when
      // the spec is complete; --dispatch (gated above) creates normally.
      task = store.createTask(spec, asActor(ownerFlag), args.bool('dispatch') ? {} : { hold: true })
    } catch (err) {
      rethrowValidation(err, 'task spec')
    }

    console.log(`created ${bold(task.id)} (${task.state})`)
    console.log(dim(`  ${docRef} (recorded in the task's context, pinned to this exact content)`))

    if (task.state === 'intake') {
      console.log('')
      if (missing.length > 0) {
        console.log(`  missing: ${bold(missing.join(', '))} — parked in ${bold('intake')} (durable, never dispatched)`)
        console.log('')
        console.log(`  To release it, finish the spec — a complete revised spec leaves intake.`)
        console.log('')
        for (const line of refinementGuidance(task.id)) console.log(line)
      } else {
        console.log(`  parked in ${bold('intake')} (durable, never dispatched) — spec is complete; re-run with ${bold('--dispatch')} to queue immediately`)
        console.log('')
        console.log(`  To release it: revise the task — a complete revised spec leaves intake:`)
        console.log(dim(`       echo '{}' > patch.json   # or any fields to update`))
        console.log(dim(`       maop task revise ${task.id} --file patch.json --reason "release from intake"`))
      }
    } else {
      console.log(`  queued for planning — the planner decomposes it into child tasks`)
      console.log(`  watch:     maop task show ${task.id}`)
      if (config.port !== 0) console.log(`  dashboard: http://127.0.0.1:${config.port}`)
    }
    return 0
  } finally {
    store.close()
  }
}
