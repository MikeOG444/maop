/**
 * The project registry (schema v5): which projects this orchestrator serves,
 * where each one's repository lives, and the owner settings the CLI and the
 * dashboard share. A project's id is the slug stored in `tasks.project`, so
 * history recorded before the registry existed attaches to it unchanged.
 *
 * The registry never touches a project's files. Setting a repository up
 * (open / clone / create) is projects.ts; this module only records the result.
 */
import type Database from 'better-sqlite3'
import { existsSync, realpathSync } from 'node:fs'
import { newId, nowIso } from './ids.ts'
import { EVENT, TERMINAL_STATES } from './types.ts'

export type ProjectSource = 'opened' | 'cloned' | 'created' | 'legacy'
export type ProjectStatus = 'active' | 'archived'

export interface Project {
  /** Slug; equals tasks.project for every task in this project. */
  id: string
  /** Display name. */
  name: string
  /** Absolute real path of the repository root; null = no repository (inline deliverables only). */
  path: string | null
  source: ProjectSource
  /** Where it was cloned from, or its origin remote when known. */
  remoteUrl: string | null
  status: ProjectStatus
  /** Per-project retention override in days; null = the global default. */
  retentionDays: number | null
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

/** Owner settings keys. */
export const SETTING = {
  /** Default Projects folder: where clone/create put a project when no destination is given. */
  PROJECTS_FOLDER: 'projectsFolder',
  /** The project the CLI and dashboard select when none is named. */
  DEFAULT_PROJECT: 'defaultProject',
  /** Global retention in days for eligible terminal records; unset = never auto-apply. */
  RETENTION_DAYS: 'retentionDays',
  /** 'true' = retention also forgets PRD trees whose result was published; unset = they are kept. */
  RETENTION_INCLUDE_PUBLISHED: 'retentionIncludePublished',
} as const

/** A lowercase slug: a-z, 0-9 and single dashes; never empty. */
export function slugify(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  return s || 'project'
}

function rowToProject(r: Record<string, unknown>): Project {
  return {
    id: r.id as string,
    name: r.name as string,
    path: (r.path as string | null) ?? null,
    source: r.source as ProjectSource,
    remoteUrl: (r.remote_url as string | null) ?? null,
    status: r.status as ProjectStatus,
    retentionDays: (r.retention_days as number | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    archivedAt: (r.archived_at as string | null) ?? null,
  }
}

export class ProjectRegistry {
  constructor(private readonly db: Database.Database) {}

  private event(type: string, actor: string, data: Record<string, unknown>): void {
    this.db
      .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
      .run(newId('ev'), null, type, actor, JSON.stringify(data), nowIso())
  }

  /**
   * Register every project id already used by tasks (history recorded before
   * the registry), plus `configProject`, as legacy projects without a path.
   * Idempotent; never changes an existing row.
   */
  registerLegacy(configProject?: string): void {
    const ids = new Set(
      (this.db.prepare(`SELECT DISTINCT project FROM tasks`).all() as { project: string }[]).map((r) => r.project)
    )
    if (configProject) ids.add(configProject)
    const now = nowIso()
    const insert = this.db.prepare(
      `INSERT INTO projects(id, name, path, source, status, created_at, updated_at)
       VALUES(?, ?, NULL, 'legacy', 'active', ?, ?) ON CONFLICT(id) DO NOTHING`
    )
    for (const id of ids) {
      if (insert.run(id, id, now, now).changes > 0) this.event(EVENT.PROJECT_REGISTERED, 'system', { projectId: id, source: 'legacy' })
    }
  }

  /**
   * Store every existing project path in its on-disk spelling. A path recorded
   * in another letter case (a Projects folder typed as ~/Projects for a folder
   * named ~/projects, on a case-insensitive disk) never matches what git
   * reports, so the project looked like it was no longer a repository root.
   * Idempotent; a path that is gone, or whose canonical form another project
   * already holds, is left as it is.
   */
  canonicalizePaths(): void {
    for (const p of this.list({ includeArchived: true })) {
      if (!p.path || !existsSync(p.path)) continue
      let canonical: string
      try {
        canonical = realpathSync.native(p.path)
      } catch {
        continue
      }
      if (canonical === p.path || this.getByPath(canonical)) continue
      this.db.prepare(`UPDATE projects SET path = ?, updated_at = ? WHERE id = ?`).run(canonical, nowIso(), p.id)
      this.event(EVENT.PROJECT_UPDATED, 'system', { projectId: p.id, patch: { path: canonical }, reason: 'path stored in its on-disk spelling' })
    }
  }

  list(opts: { includeArchived?: boolean } = {}): Project[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM projects ${opts.includeArchived ? '' : `WHERE status = 'active'`} ORDER BY status = 'archived', name COLLATE NOCASE, id`
      )
      .all() as Record<string, unknown>[]
    return rows.map(rowToProject)
  }

  get(id: string): Project | undefined {
    const r = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    return r ? rowToProject(r) : undefined
  }

  getByPath(path: string): Project | undefined {
    const r = this.db.prepare(`SELECT * FROM projects WHERE path = ?`).get(path) as Record<string, unknown> | undefined
    return r ? rowToProject(r) : undefined
  }

  /**
   * Every repository path the project has had, oldest first, the current one
   * last: the path it was registered with and each relink (from the
   * project.registered / project.updated events).
   */
  pathHistory(id: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT type, data FROM events WHERE task_id IS NULL AND type IN (?, ?) AND json_extract(data, '$.projectId') = ? ORDER BY seq ASC`
      )
      .all(EVENT.PROJECT_REGISTERED, EVENT.PROJECT_UPDATED, id) as { type: string; data: string }[]
    const out: string[] = []
    const add = (p: unknown) => {
      if (typeof p !== 'string' || !p) return
      const i = out.indexOf(p)
      if (i >= 0) out.splice(i, 1)
      out.push(p)
    }
    for (const r of rows) {
      const d = JSON.parse(r.data) as { path?: unknown; patch?: { path?: unknown } }
      add(r.type === EVENT.PROJECT_REGISTERED ? d.path : d.patch?.path)
    }
    const cur = this.get(id)?.path
    if (cur) add(cur)
    return out
  }

  /** A free id derived from `name`: the slug, then slug-2, slug-3, … */
  freeId(name: string): string {
    const base = slugify(name)
    let id = base
    for (let n = 2; this.get(id); n++) id = `${base}-${n}`
    return id
  }

  /** Record a project. Throws when the id or path is already registered. */
  register(input: { id: string; name: string; path: string | null; source: ProjectSource; remoteUrl?: string | null }, actor: string): Project {
    if (this.get(input.id)) throw new Error(`project id "${input.id}" is already registered`)
    if (input.path && this.getByPath(input.path)) throw new Error(`${input.path} is already registered as project "${this.getByPath(input.path)!.id}"`)
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO projects(id, name, path, source, remote_url, status, created_at, updated_at) VALUES(?,?,?,?,?, 'active', ?, ?)`
      )
      .run(input.id, input.name, input.path, input.source, input.remoteUrl ?? null, now, now)
    this.event(EVENT.PROJECT_REGISTERED, actor, { projectId: input.id, path: input.path, source: input.source })
    return this.get(input.id)!
  }

  /** Change display name, path, remote or retention. Throws on an unknown id or a path already taken. */
  update(id: string, patch: { name?: string; path?: string | null; remoteUrl?: string | null; retentionDays?: number | null }, actor: string): Project {
    const cur = this.get(id)
    if (!cur) throw new Error(`unknown project "${id}"`)
    if (patch.path && patch.path !== cur.path) {
      const other = this.getByPath(patch.path)
      if (other) throw new Error(`${patch.path} is already registered as project "${other.id}"`)
    }
    if (patch.retentionDays != null && (!Number.isInteger(patch.retentionDays) || patch.retentionDays < 1)) {
      throw new Error('retentionDays must be a positive whole number of days, or null')
    }
    const next = {
      name: patch.name?.trim() || cur.name,
      path: patch.path === undefined ? cur.path : patch.path,
      remoteUrl: patch.remoteUrl === undefined ? cur.remoteUrl : patch.remoteUrl,
      retentionDays: patch.retentionDays === undefined ? cur.retentionDays : patch.retentionDays,
    }
    this.db
      .prepare(`UPDATE projects SET name = ?, path = ?, remote_url = ?, retention_days = ?, updated_at = ? WHERE id = ?`)
      .run(next.name, next.path, next.remoteUrl, next.retentionDays, nowIso(), id)
    this.event(EVENT.PROJECT_UPDATED, actor, { projectId: id, patch })
    return this.get(id)!
  }

  /** Tasks in a project that are not in a terminal state. */
  activeTaskCount(id: string): number {
    const ph = TERMINAL_STATES.map(() => '?').join(',')
    return (
      this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE project = ? AND state NOT IN (${ph})`).get(id, ...TERMINAL_STATES) as {
        n: number
      }
    ).n
  }

  /**
   * Archive: the project leaves the active view and the pool stops serving it;
   * every record stays. Refused while the project has unfinished tasks.
   */
  archive(id: string, actor: string): Project {
    const cur = this.get(id)
    if (!cur) throw new Error(`unknown project "${id}"`)
    if (cur.status === 'archived') return cur
    const active = this.activeTaskCount(id)
    if (active > 0) throw new Error(`project "${id}" has ${active} unfinished task(s); finish or cancel them before archiving`)
    const now = nowIso()
    this.db.prepare(`UPDATE projects SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id)
    this.event(EVENT.PROJECT_ARCHIVED, actor, { projectId: id })
    return this.get(id)!
  }

  unarchive(id: string, actor: string): Project {
    const cur = this.get(id)
    if (!cur) throw new Error(`unknown project "${id}"`)
    if (cur.status === 'active') return cur
    this.db.prepare(`UPDATE projects SET status = 'active', archived_at = NULL, updated_at = ? WHERE id = ?`).run(nowIso(), id)
    this.event(EVENT.PROJECT_UNARCHIVED, actor, { projectId: id })
    return this.get(id)!
  }

  // -- settings ----------------------------------------------------------------

  getSetting(key: string): string | null {
    const r = this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  /** Set (or with null, clear) an owner setting. */
  setSetting(key: string, value: string | null, actor: string): void {
    if (value == null) this.db.prepare(`DELETE FROM settings WHERE key = ?`).run(key)
    else
      this.db
        .prepare(`INSERT INTO settings(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(key, value, nowIso())
    this.event(EVENT.SETTING_CHANGED, actor, { key, value })
  }
}
