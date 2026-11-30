import { ProjectDelivery, ResultActionError, type ResultView } from '@maop/orchestrator'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext } from '../context.ts'
import { bold, dim } from '../output.ts'

const RESULT_HELP = `${bold('maop result')} — a PRD's code result: where it is, what changed, how to open it

Usage:
  maop result <prd-id> [--diff] [--json]           Repo, published branch, base, commit, diff stat, verification, commands
  maop result <prd-id> open [--finder|--code]      Open the result locally: check its branch out into its own
                                                   folder next to the project (nothing is merged), and
                                                   optionally show it in Finder or VS Code
  maop result <prd-id> merge [--by name]           Merge the verified result into its base branch (refused on a dirty
                                                   checkout or when conflicts would need resolving)
  maop result <prd-id> push [--remote r] [--by n]  Push the published branch to the project's remote
  maop result <prd-id> remote add <name> <url>     Add a remote to the project repository
  maop result <prd-id> publish [--by name]         Retry a failed publication of the verified result now

The verified result is published automatically as a local branch maop/<prd>-<id>
in the project repository (your working tree and current branch are never touched).
A failed publication is retried automatically (after 1 min, doubling, at most 1 h
apart, up to 10 attempts); publish retries it right away.
Merge, push and adding a remote happen only when you ask: each is recorded as an
approved decision and an outbox action, and is never repeated blindly.
Any task id of the PRD's tree resolves to its PRD.`

function printView(v: ResultView, withDiff: boolean): void {
  console.log(`${bold(v.prd.title)} ${dim(v.prd.id)} — ${bold(v.status)}`)
  console.log(`  ${v.message}`)
  if (!v.repo) return
  console.log(`  repo:      ${v.repo}`)
  if (v.base) console.log(`  base:      ${v.base.branch ?? '(detached)'}@${v.base.commit.slice(0, 12)}`)
  if (v.commit) console.log(`  commit:    ${v.commit}${v.hubBranch ? dim(`  (MAOP hub ${v.hubBranch})`) : ''}`)
  if (v.published) console.log(`  branch:    ${bold(v.published.branch)}`)
  if (v.merged) console.log(`  merged:    into ${v.merged.into} at ${v.merged.commit.slice(0, 12)}${v.merged.fastForward ? ' (fast-forward)' : ''}`)
  for (const p of v.pushed) console.log(`  pushed:    ${p.branch} → ${p.remote}`)
  if (v.verification) console.log(`  verified:  ${v.verification.verdict} by ${v.verification.by} at ${v.verification.at}`)
  for (const c of v.verification?.criteria ?? []) console.log(`    ${c.status.padEnd(9)} ${c.criterion}${c.evidence ? dim(` — ${c.evidence}`) : ''}`)
  for (const c of v.checks) console.log(`  check:     ${c.name} ${c.status}${c.detail ? dim(` — ${c.detail}`) : ''}`)
  if (v.delivery?.links.length) {
    console.log('  includes:')
    for (const l of v.delivery.links) console.log(`    ${l.title} ${dim(`(${l.taskId})`)}`)
  }
  if (v.conflict) {
    console.log(`  conflict:  ${v.conflict.children.map((c) => `'${c.title}' (${c.taskId})`).join(', ')} in ${v.conflict.files.join(', ')}`)
    for (const c of v.conflict.commands) {
      console.log(`  resolve:   ${c}   ${dim(c.includes(' rework ') ? '(redo that child on top of the other’s verified work)' : '(split the work differently)')}`)
    }
    if (v.conflict.decisionId) console.log(`  decide:    maop decide ${v.conflict.decisionId} approve   ${dim('(retry the integration unchanged)')}`)
  }
  if (v.workspace) console.log(`  workspace: ${v.workspace}${/\.integrate\/?$/.test(v.workspace) ? dim(' (rebuilt by MAOP on each attempt — don’t edit here)') : ''}`)
  if (v.remotes.length) console.log(`  remotes:   ${v.remotes.map((r) => `${r.name} ${r.url}`).join(', ')}`)
  if (v.diff) console.log(`\n${v.diff.stat}`)
  const cmds = Object.entries(v.commands).filter(([, c]) => c)
  if (cmds.length) {
    console.log('')
    for (const [k, c] of cmds) console.log(`  ${dim(k.padEnd(7))} ${c}`)
  }
  for (const a of v.actions) {
    const r = a.result as { refused?: string; error?: string } | null
    console.log(`  ${dim('action')}  ${a.kind.replace('maop.', '')} ${a.status}${r?.refused ? ` — ${r.refused}` : r?.error ? ` — ${r.error}` : ''}`)
  }
  if (withDiff && v.diff?.diff) {
    console.log('\n' + v.diff.diff + (v.diff.truncated ? `\n${dim(`[diff truncated: ${v.diff.bytes} bytes; see the full diff with the diff command above]`)}` : ''))
  }
}

export async function cmdResult(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { diff: 'boolean', json: 'boolean', by: 'string', remote: 'string', finder: 'boolean', code: 'boolean' }, 'result')
  if (args.helpRequested) {
    console.log(RESULT_HELP)
    return 0
  }
  const [id, verb, ...rest] = args.positionals
  if (!id) throw new CliError('usage: maop result <prd-id> [open|merge|push|publish|remote add <name> <url>] [--diff]')
  const { store, config } = openContext()
  try {
    if (!store.getTask(id)) throw new CliError(`no task with id '${id}'`)
    const delivery = new ProjectDelivery({ store, config, log: () => {} })
    if (!verb) {
      const view = await delivery.result(id, { diff: args.bool('diff') })
      if (args.bool('json')) console.log(JSON.stringify(view, null, 2))
      else printView(view, args.bool('diff'))
      return 0
    }
    const by = asActor(args.str('by'))
    if (verb === 'open') {
      if (args.bool('finder') && args.bool('code')) throw new CliError('use --finder or --code, not both')
      const app = args.bool('code') ? 'vscode' : args.bool('finder') ? 'finder' : undefined
      try {
        const copy = await delivery.openLocal(id, by, app)
        if (args.bool('json')) console.log(JSON.stringify(copy, null, 2))
        else {
          console.log(`${bold(copy.created ? 'Opened locally' : copy.updated ? 'Updated the local copy' : 'Local copy')}: ${copy.path}`)
          console.log(`  branch ${copy.branch ?? `(detached at ${copy.head?.slice(0, 12)})`}${copy.dirty ? `, ${copy.dirty} uncommitted change(s)` : ''}`)
          if (copy.note) console.log(`  ${dim(copy.note)}`)
          console.log(`  ${dim('open it:')} code ${copy.path}   ${dim('or')}   open ${copy.path}`)
          console.log(`  ${dim('Nothing was merged; your project folder and its branch are untouched. Remove the copy with')} git -C ${copy.path} worktree remove .`)
        }
      } catch (err) {
        if (err instanceof ResultActionError) throw new CliError(err.message)
        throw err
      }
      return 0
    }
    let out
    try {
      if (verb === 'publish') out = await delivery.retryPublish(id, by)
      else if (verb === 'merge') out = await delivery.request(id, 'merge', by)
      else if (verb === 'push') out = await delivery.request(id, 'push', by, { remote: args.str('remote') })
      else if (verb === 'remote') {
        if (rest[0] !== 'add' || !rest[1] || !rest[2]) throw new CliError('usage: maop result <prd-id> remote add <name> <url>')
        out = await delivery.request(id, 'remote', by, { name: rest[1], url: rest[2] })
      } else throw new CliError(`unknown result action '${verb}' (open, merge, push, publish, remote add)`)
    } catch (err) {
      if (err instanceof ResultActionError) throw new CliError(err.message)
      throw err
    }
    const a = out.action
    const r = (a.result ?? {}) as Record<string, unknown>
    if (a.status === 'succeeded') {
      console.log(`${bold(verb)} ${out.reused ? 'already done' : 'done'} ${dim(`(action ${a.id}${a.decisionId ? `, decision ${a.decisionId}` : ''})`)}`)
      if (verb === 'merge') console.log(`  ${String(r['branch'])} is now ${String(r['mergedAs']).slice(0, 12)}${r['fastForward'] ? ' (fast-forward)' : ''}`)
      if (verb === 'push') console.log(`  ${String(r['branch'])} → ${String(r['remote'])}`)
      if (verb === 'publish') console.log(`  published as ${String(r['branch'])}`)
      return 0
    }
    if (a.status === 'failed') {
      throw new CliError(`${verb} not done: ${String(r['refused'] ?? r['error'] ?? 'see maop events')}`)
    }
    console.log(`${verb} ${a.status} ${dim(`(action ${a.id})`)}`)
    return 0
  } finally {
    store.close()
  }
}
