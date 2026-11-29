import type { RoleStats } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { bold, dim, table, truncate } from '../output.ts'
import { cutoffIso } from './purge.ts'

const HELP = `${bold('maop report')} — telemetry report: totals, per-role stats, top costs, signals

Usage: maop report [--since <Nd|Nh>]

Options:
  --since D   Window over run records: <N>d or <N>h (default 7d)

Signals are rule-based improvement hints read off the run telemetry — inputs
for a human improving roles and skills, not automated judgments.`

export function parseSince(raw: string): number {
  const m = /^(\d+)([dh])$/.exec(raw)
  if (!m) throw new CliError(`--since expects <N>d or <N>h (e.g. 7d), got '${raw}'`)
  return Number(m[1]) * (m[2] === 'd' ? 86_400_000 : 3_600_000)
}

function usd(v: number): string {
  return '$' + (Math.abs(v) >= 1 || v === 0 ? v.toFixed(2) : v.toFixed(4))
}

function roleLabel(s: RoleStats): string {
  return `${s.role}@${s.roleVersion ? s.roleVersion.slice(0, 8) : '-'}`
}

function collectSignals(stats: RoleStats[]): string[] {
  const signals: string[] = []
  for (const s of stats) {
    const verifyTotal = s.verifyPass + s.verifyFail
    if (verifyTotal > 0 && s.verifyFail > 0.25 * verifyTotal) {
      const pct = Math.round((100 * s.verifyFail) / verifyTotal)
      signals.push(
        `${roleLabel(s)}: ${pct}% of verifications fail — review the role's instructions and the quality of tasks' acceptance criteria`
      )
    }
    if (s.runs > 0 && s.staleOrReleased > 0.2 * s.runs) {
      const pct = Math.round((100 * s.staleOrReleased) / s.runs)
      signals.push(
        `${roleLabel(s)}: ${pct}% of runs end stale/released/expired — tune the claim lease (leaseMs) or step timeouts for this role`
      )
    }
  }
  // Role-pin A/B: two versions of the same role with a >2x cost-per-delivered gap.
  const byRole = new Map<string, RoleStats[]>()
  for (const s of stats) {
    if (s.costPerDelivered === null || !s.roleVersion) continue
    ;(byRole.get(s.role) ?? byRole.set(s.role, []).get(s.role)!).push(s)
  }
  for (const [role, versions] of byRole) {
    if (versions.length < 2) continue
    const sorted = [...versions].sort((a, b) => a.costPerDelivered! - b.costPerDelivered!)
    const cheap = sorted[0]!
    const dear = sorted[sorted.length - 1]!
    if (dear.costPerDelivered! > 2 * cheap.costPerDelivered! && cheap.costPerDelivered! > 0) {
      const ratio = (dear.costPerDelivered! / cheap.costPerDelivered!).toFixed(1)
      signals.push(
        `${role}: version ${dear.roleVersion!.slice(0, 8)} costs ${ratio}x more per delivered task than ${cheap
          .roleVersion!.slice(0, 8)} — role-pin A/B signal; compare the versions and pin the better one`
      )
    }
  }
  return signals
}

export async function cmdReport(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { since: 'string' }, 'report')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const sinceRaw = args.str('since') ?? '7d'
  const since = cutoffIso(parseSince(sinceRaw), '--since')

  const { store } = openContext()
  try {
    const stats = store.roleStats({ since })
    const totals = stats.reduce(
      (acc, s) => ({
        runs: acc.runs + s.runs,
        delivered: acc.delivered + s.delivered,
        costUsd: acc.costUsd + s.totalCostUsd,
        inputTokens: acc.inputTokens + s.totalInputTokens,
        outputTokens: acc.outputTokens + s.totalOutputTokens,
      }),
      { runs: 0, delivered: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 }
    )

    console.log(bold(`MAOP report — runs since ${since} (${sinceRaw})`))

    console.log(`\n${bold('TOTALS')}`)
    console.log(
      `  runs ${totals.runs}   delivered ${totals.delivered}   cost ${usd(totals.costUsd)}   tokens in/out ${totals.inputTokens}/${totals.outputTokens}`
    )

    if (stats.length > 0) {
      console.log(`\n${bold('BY ROLE')}`)
      const rows = stats.map((s) => [
        s.role,
        s.roleVersion ? s.roleVersion.slice(0, 8) : '-',
        String(s.runs),
        String(s.delivered),
        `${s.verifyPass}/${s.verifyFail}`,
        String(s.staleOrReleased),
        usd(s.totalCostUsd),
        s.costPerDelivered === null ? '-' : usd(s.costPerDelivered),
      ])
      console.log(table(['role', 'version', 'runs', 'dlvd', 'v-pass/fail', 'stale', 'cost', 'cost/dlvd'], rows))
    }

    const ROOT_SCAN_LIMIT = 2000
    const scanned = store.listTasks({ limit: ROOT_SCAN_LIMIT })
    const roots = scanned.filter((t) => !t.parentId)
    const costed = roots
      .map((t) => ({ task: t, cost: store.taskCost(t.id, { since }) }))
      .filter((x): x is { task: (typeof roots)[number]; cost: NonNullable<ReturnType<typeof store.taskCost>> } =>
        x.cost !== undefined && x.cost.subtree.runs > 0
      )
      .sort((a, b) => b.cost.subtree.costUsd - a.cost.subtree.costUsd || b.cost.subtree.runs - a.cost.subtree.runs)
      .slice(0, 5)
    if (scanned.length === ROOT_SCAN_LIMIT) {
      console.log(`\n${dim(`warning: ranking considered only the first ${ROOT_SCAN_LIMIT} tasks`)}`)
    }
    if (costed.length > 0) {
      console.log(`\n${bold('TOP TASKS BY COST')} ${dim('(root tasks, subtree totals)')}`)
      const rows = costed.map(({ task, cost }) => [
        task.id,
        truncate(task.title, 44),
        usd(cost.subtree.costUsd),
        String(cost.subtree.runs),
      ])
      console.log(table(['id', 'title', 'cost', 'runs'], rows))
    }

    const signals = collectSignals(stats)
    if (signals.length > 0 || totals.runs === 0) {
      console.log(`\n${bold('SIGNALS')}`)
      if (totals.runs === 0) {
        console.log(dim('  telemetry is empty — run records appear once workers execute tasks'))
      }
      for (const s of signals) console.log(`  - ${s}`)
    }
    console.log(
      `\n${dim("These signals are inputs for a human improving roles and skills — the guiding principles' improvement loop.")}`
    )
    return 0
  } finally {
    store.close()
  }
}
