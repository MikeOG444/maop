import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'

export const MaopConfigSchema = z.object({
  /** SQLite database path for the shared task record. */
  dbPath: z.string().default('.maop/maop.db'),
  /** Directory holding roles/ and skills/ (the role catalog data). */
  catalogDir: z.string().default('catalog'),
  /** Where worker harnesses provision per-task workspaces. */
  workspacesDir: z.string().default('.maop/workspaces'),
  /** Orchestrator HTTP port (dashboard + API). Binds to 127.0.0.1. */
  port: z.number().int().default(4100),
  /** Project name; must be non-empty (an empty project cannot scope claims). */
  project: z.string().min(1).default('default'),
  /** Poll interval for orchestrator and worker watcher loops, ms. */
  pollMs: z.number().int().default(2000),
  /** Claim lease duration, ms. Workers heartbeat at lease/3. */
  leaseMs: z.number().int().default(5 * 60_000),
  /**
   * Deployment flag waiving the no-self-verification rule (authority.md §4.3):
   * when true, the agent that recorded a task's latest delivery may also claim
   * its verification. Every waived claim is recorded on the claim.created
   * event (`selfVerifyWaived: true`) so the record shows independence was waived.
   */
  allowSelfVerify: z.boolean().default(false),
  /**
   * Worker pool (v0.3): when enabled, the orchestrator starts with zero
   * workers and brings them online as demand requires, within these limits.
   * Always present after parse (defaults fill a missing or partial object).
   */
  /**
   * Planning limits per intake (oversized-PRD planning). A task at depth d
   * (root d = 0) plans at level d + 1 and may create briefs only while
   * d + 1 < maxDepth. Replays of an applied plan consume no budget.
   */
  planning: z
    .object({
      /** Planning levels, the root at level 1. */
      maxDepth: z.number().int().min(1).default(3),
      /** Generated briefs and tasks per intake, excluding the root. */
      maxTasksPerIntake: z.number().int().min(1).default(40),
      /** Distinct planning rounds per task revision. */
      maxPlanningRounds: z.number().int().min(1).default(3),
    })
    .default({}),
  pool: z
    .object({
      /** Pool off by default: workers are started by hand unless enabled. */
      enabled: z.boolean().default(false),
      /** Upper bound on pool-managed workers running at once. */
      maxWorkers: z.number().int().min(1).default(2),
      /** Runner spawned workers use. */
      runner: z.enum(['mock', 'claude', 'herder']).default('claude'),
      /** Roles spawned workers may load: 'all' = every catalog role. */
      roles: z.union([z.literal('all'), z.array(z.string())]).default('all'),
      /** A spawned worker exits after this long with no successful claim. */
      idleStopMs: z.number().int().min(1000).default(120_000),
      /** Claim-poll interval passed to spawned workers, ms. */
      pollMs: z.number().int().min(100).default(1000),
    })
    .default({}),
})
export type MaopConfig = z.output<typeof MaopConfigSchema> & { root: string }
export type PlanningLimits = MaopConfig['planning']

/** Load maop.config.json from `root` (defaults applied for missing fields). */
export function loadConfig(root: string = process.cwd()): MaopConfig {
  const file = join(root, 'maop.config.json')
  let raw: unknown = {}
  if (existsSync(file)) {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  }
  const cfg = MaopConfigSchema.parse(raw)
  return {
    ...cfg,
    root,
    dbPath: resolve(root, cfg.dbPath),
    catalogDir: resolve(root, cfg.catalogDir),
    workspacesDir: resolve(root, cfg.workspacesDir),
  }
}
