/**
 * Active-by-default views. The Board and the attention list show current
 * work: every non-terminal task, plus tasks that finished within the last
 * RECENT_MS (so a just-completed result does not vanish the moment it is
 * done). Tasks of archived projects are left out. `history=1` shows
 * everything, archived projects included; `includeArchived=1` alone adds
 * archived projects' current work back.
 */
import { TERMINAL_STATES, type Store, type Task } from '@maop/core'

/** How long a finished task stays on the default Board. */
export const RECENT_MS = 24 * 60 * 60_000

export interface ViewScope {
  history: boolean
  includeArchived: boolean
  now: number
}

const truthy = (v: string | undefined) => v === '1' || v === 'true' || v === 'yes'

export function viewScope(query: (name: string) => string | undefined, now = Date.now()): ViewScope {
  const history = truthy(query('history'))
  return { history, includeArchived: history || truthy(query('includeArchived')), now }
}

export function archivedProjects(store: Store): Set<string> {
  return new Set(store.projects.list({ includeArchived: true }).filter((p) => p.status === 'archived').map((p) => p.id))
}

export function isFinished(t: Pick<Task, 'state'>): boolean {
  return TERMINAL_STATES.includes(t.state)
}

/** Is this task part of the view? */
export function inView(t: Pick<Task, 'state' | 'updatedAt' | 'project'>, scope: ViewScope, archived: Set<string>): boolean {
  if (!scope.includeArchived && archived.has(t.project)) return false
  if (scope.history) return true
  return !isFinished(t) || scope.now - Date.parse(t.updatedAt) < RECENT_MS
}

export interface HiddenCounts {
  /** Finished more than RECENT_MS ago (shown with history on). */
  finished: number
  /** In archived projects (shown with history on). */
  archived: number
}

/** Filter a task list and say what was left out. */
export function scopeTasks<T extends Pick<Task, 'state' | 'updatedAt' | 'project'>>(
  tasks: T[],
  scope: ViewScope,
  archived: Set<string>
): { tasks: T[]; hidden: HiddenCounts } {
  const hidden: HiddenCounts = { finished: 0, archived: 0 }
  const out: T[] = []
  for (const t of tasks) {
    if (inView(t, scope, archived)) out.push(t)
    else if (!scope.includeArchived && archived.has(t.project)) hidden.archived += 1
    else hidden.finished += 1
  }
  return { tasks: out, hidden }
}

/** Attention items whose task is in an archived project leave the default view. */
export function scopeNeedsYou<I extends { task: { id: string } | null }>(store: Store, items: I[], scope: ViewScope, archived = archivedProjects(store)): I[] {
  if (scope.includeArchived || archived.size === 0) return items
  return items.filter((i) => {
    if (!i.task) return true
    const t = store.getTask(i.task.id)
    return !t || !archived.has(t.project)
  })
}
