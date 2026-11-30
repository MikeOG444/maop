import { bold, dim } from './output.ts'

export const ROOT_HELP = `${bold('maop')} — asynchronous multi-agent orchestration

${bold('Usage:')} maop <command> [options]

${bold('Setup')}
  init [--force]                       Write maop.config.json, create .maop/, scaffold the catalog

${bold('Projects')}
  projects [--all]                     Repositories MAOP works in (open|clone|new|folder|default|relink|archive …)

${bold('Tasks')}
  intake <file> [--dispatch] [--title T] [...]        Bring a PRD/spec/doc in as a task (see docs/intake.md)
  task create --title T --outcome O --owner X [...]   Create a task (or --file spec.json)
  task list [--state a,b] [--project p] [--json]      List tasks
  task show <id> [--json]                             Full task record: spec, claims, deliveries, events
  task cancel <id> --reason R [--by name]             Cancel a live task
  task ack <id> [--by name]                           Acknowledge a presented task
  task revise <id> --file patch.json --reason R       Amend the spec (bumps revision, re-routes)
  task release <id> [--dry-run]                       Release a parked draft PRD (shows the target, pins the base)
  task rework <child-id> [--by name]                  Integration conflict: redo that child on top of the other's verified work

${bold('Results')}
  result <prd-id> [--diff]                            A PRD's code result: published branch maop/…, diff, evidence, commands
  result <prd-id> merge|push [--remote r]             Merge into the base branch / push the branch (explicit, recorded)
  result <prd-id> remote add <name> <url>             Add a remote to the project repository
  result <prd-id> publish                             Retry a failed publication of the verified result now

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
  metrics [--project p] [--prd id] [--range 7d]   Totals + breakdown: All projects → Project → PRD
  purge [--older-than 30d] [--yes]     Delete old terminal tasks (dry run unless --yes)
  cleanup [--project p] [--older-than 30d] [--workers] [--workspaces] [--yes]   Preview/apply cleanup per project and age
  cleanup retention [--days N|--off] [--project p]    Retention: global default, per-project override
  cleanup sizes                        Database and workspace sizes per project
  demo [--pool | --tree | --live]      End-to-end proof: mock runner (--pool: zero workers; --tree: oversized PRD) or live agents

${dim("Run 'maop <command> --help' for details on any command.")}`
