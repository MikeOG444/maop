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
})
export type MaopConfig = z.output<typeof MaopConfigSchema> & { root: string }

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
