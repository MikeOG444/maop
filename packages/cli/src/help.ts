import { bold, dim } from './output.ts'

export const ROOT_HELP = `${bold('maop')} — asynchronous multi-agent orchestration

${bold('Usage:')} maop <command> [options]

${bold('Setup')}
  init [--force]                       Write maop.config.json, create .maop/, scaffold the catalog

${bold('Tasks')}
  intake <file> [--dispatch] [--title T] [...]        Bring a PRD/spec/doc in as a task (see docs/intake.md)
  task create --title T --outcome O --owner X [...]   Create a task (or --file spec.json)
  task list [--state a,b] [--project p] [--json]      List tasks
  task show <id> [--json]                             Full task record: spec, claims, deliveries, events
  task cancel <id> --reason R [--by name]             Cancel a live task
  task ack <id> [--by name]                           Acknowledge a presented task
  task revise <id> --file patch.json --reason R       Amend the spec (bumps revision, re-routes)

${bold('Results')}
  result <prd-id> [--diff]                            A PRD's code result: published branch maop/…, diff, evidence, commands
  result <prd-id> merge|push [--remote r]             Merge into the base branch / push the branch (explicit, recorded)
  result <prd-id> remote add <name> <url>             Add a remote to the project repository

${bold('Decisions')}
  decisions [--status pending|approved|denied]        Decision inbox (default: pending)
  decide <id> approve|deny [--note n] [--by name]     Resolve a decision

${bold('Fleet')}
  orchestrator                         Run the dispatcher + HTTP API + dashboard (+ worker pool when pool.enabled)
  worker --roles a,b [--runner mock|claude|herder] [--id w1]   Start a worker by hand (not needed with the pool)
  workers                              Worker registry with heartbeats

${bold('Catalog')}
  roles                                Roles with versions and pin status
  roles pin <name> [--by name]         Approve the current role version for dispatch
  catalog list                         Skill registry
  catalog audit                        Flag unpinned/untrusted catalog entries
  catalog pin [skillName]              Resolve + write pins into the skill registry

${bold('Observability')}
  events [--task id] [--follow]        Append-only audit log (--follow polls every 1s)
  report [--since 7d]                  Telemetry: totals, per-role stats, top costs, signals
  purge [--older-than 30d] [--yes]     Delete old terminal tasks (dry run unless --yes)
  demo [--pool | --tree | --live]      End-to-end proof: mock runner (--pool: zero workers; --tree: oversized PRD) or live agents

${dim("Run 'maop <command> --help' for details on any command.")}`
