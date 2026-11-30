// Storage view: database and workspace sizes, retention settings, and
// cleanup (preview per project and age, then apply after a confirmation
// that states exactly what is deleted and what is protected).
//
// A preview runs git checks over workspaces, so this view never recomputes
// on live events: it loads once when opened and then only on the owner's
// own actions (Preview, Apply, Save, Refresh). The form survives refreshes.

import { api, toast } from './api.js'
import { esc, timeSpan } from './util.js'
import { identity } from './ui.js'

const AGES = [
  ['1d', '1 day'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['90d', '90 days'],
  ['180d', '180 days'],
  ['365d', '1 year'],
]
const STATES = ['done', 'canceled', 'superseded', 'failed']
const DEFAULT_STATES = ['done', 'canceled', 'superseded']

const form = {
  project: '',
  olderThan: '30d',
  states: new Set(DEFAULT_STATES),
  records: true,
  workers: true,
  workspaces: true,
  includePublished: false,
}
let preview = null // the last preview shown, with the params it was computed for
let lastApplied = null
let busy = false

export function formatBytes(n) {
  n = Number(n) || 0
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}

function params() {
  const p = new URLSearchParams()
  if (form.project) p.set('project', form.project)
  p.set('olderThan', form.olderThan)
  p.set('states', [...form.states].join(','))
  p.set('records', form.records ? '1' : '0')
  p.set('workers', form.workers ? '1' : '0')
  p.set('workspaces', form.workspaces ? '1' : '0')
  if (form.includePublished) p.set('includePublished', '1')
  return p
}

function plural(n, one, many = `${one}s`) {
  return `${Number(n)} ${Number(n) === 1 ? one : many}`
}

// ---------------------------------------------------------------------------

function storageHtml(s) {
  if (!s) return '<div class="muted">Loading sizes…</div>'
  const rows = (s.workspaces.byProject ?? [])
    .map((r) => `<tr><td>${r.project ? esc(r.name ?? r.project) : '<span class="muted">unattributed</span>'}${r.status === 'archived' ? ' <span class="chip">archived</span>' : ''}</td><td>${Number(r.count)}</td><td>${esc(formatBytes(r.bytes))}</td></tr>`)
    .join('')
  return `
    <div class="kv-line"><b>Database</b> ${esc(formatBytes(s.database.bytes))} file + ${esc(formatBytes(s.database.walBytes))} write-ahead log
      <span class="muted mono" title="${esc(s.database.path)}">${esc(s.database.path)}</span></div>
    <div class="kv-line"><b>Workspaces</b> ${esc(formatBytes(s.workspaces.totalBytes))}${s.workspaces.hubBytes ? ` · MAOP hubs ${esc(formatBytes(s.workspaces.hubBytes))} (never cleaned)` : ''}
      <span class="muted mono" title="${esc(s.workspaces.dir)}">${esc(s.workspaces.dir)}</span></div>
    ${rows ? `<div class="table-wrap"><table><thead><tr><th>Project</th><th>Workspaces</th><th>Space</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="muted">No workspaces.</div>'}`
}

function retentionHtml(r) {
  if (!r) return '<div class="muted">Loading retention…</div>'
  const rows = r.projects
    .map(
      (p) => `<tr>
        <td>${esc(p.name)} <span class="muted mono">${esc(p.id)}</span>${p.status === 'archived' ? ' <span class="chip">archived</span>' : ''}</td>
        <td><input type="number" min="1" step="1" class="days-input" data-ret-project="${esc(p.id)}" value="${p.retentionDays ?? ''}" placeholder="default" aria-label="Days for ${esc(p.name)}">
          <button data-ret-save="${esc(p.id)}">Save</button></td>
        <td>${p.effectiveDays == null ? '<span class="muted">off</span>' : `${Number(p.effectiveDays)} days`}</td>
        <td>${p.purgedBefore ? `before ${timeSpan(p.purgedBefore, '')}` : '<span class="muted">complete</span>'}</td>
      </tr>`
    )
    .join('')
  const last = (r.lastRuns ?? [])[0]
  return `
    <p class="muted" style="margin:0 0 8px">Retention cleans up automatically, at start and then hourly: finished task records
      (${DEFAULT_STATES.join(', ')}) and their reclaimable workspaces last updated more than the set number of days ago.
      The same protections as a manual cleanup apply. Off means nothing is cleaned up until you do it here.
      A project's own setting wins over the default; leave it blank to use the default.</p>
    <div class="kv-line"><b>Default for all projects</b>
      <input type="number" min="1" step="1" class="days-input" id="ret-global" value="${r.globalDays ?? ''}" placeholder="off" aria-label="Default retention days"> days
      <button data-ret-save="">Save</button>
      ${r.globalDays == null ? '<span class="muted">currently off</span>' : `<span class="muted">currently ${Number(r.globalDays)} days</span>`}
      ${last ? `<span class="muted">· last automatic run ${timeSpan(last.at, '')}</span>` : ''}</div>
    <div class="kv-line"><label class="inline"><input type="checkbox" id="ret-published" ${r.includePublished ? 'checked' : ''}>
      Also forget published results</label> <span class="muted">PRDs whose result was published, merged or pushed are kept unless this is on; their branches stay in the repository either way.</span></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Project</th><th>Own setting (days)</th><th>Applies</th><th title="Records last updated before this time may have been deleted">History</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`
}

function formHtml(projects) {
  const opts = [`<option value="">All projects</option>`]
    .concat(projects.map((p) => `<option value="${esc(p.id)}" ${form.project === p.id ? 'selected' : ''}>${esc(p.name)}${p.status === 'archived' ? ' (archived)' : ''}</option>`))
    .join('')
  return `
    <div class="cleanup-form">
      <label>Project <select id="cl-project">${opts}</select></label>
      <label>Older than <select id="cl-age">${AGES.map(([v, l]) => `<option value="${v}" ${form.olderThan === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <fieldset><legend>Finished as</legend>${STATES.map((s) => `<label class="inline"><input type="checkbox" data-cl-state="${s}" ${form.states.has(s) ? 'checked' : ''}> ${s}</label>`).join('')}</fieldset>
      <fieldset><legend>Include</legend>
        <label class="inline"><input type="checkbox" data-cl-inc="records" ${form.records ? 'checked' : ''}> task records</label>
        <label class="inline"><input type="checkbox" data-cl-inc="workspaces" ${form.workspaces ? 'checked' : ''}> workspaces</label>
        <label class="inline"><input type="checkbox" data-cl-inc="workers" ${form.workers ? 'checked' : ''}> stale worker entries</label>
        <label class="inline" title="PRDs whose verified result was published, merged or pushed are kept unless this is checked. Their branches stay in the repository either way."><input type="checkbox" data-cl-inc="includePublished" ${form.includePublished ? 'checked' : ''}> published results</label>
      </fieldset>
      <button class="primary" id="cl-preview">Preview</button>
    </div>`
}

function groupHtml(g) {
  const buckets = g.buckets.filter((b) => b.tasks || b.workspaces)
  const reclaim = g.workspaces.filter((w) => w.reclaimable)
  const kept = g.workspaces.filter((w) => !w.reclaimable)
  return `
  <div class="rec cleanup-group">
    <div class="rec-head"><b>${esc(g.name)}</b>
      ${g.project ? `<span class="muted mono">${esc(g.project)}</span>` : ''}
      ${g.status === 'archived' ? '<span class="chip">archived</span>' : ''}
      ${g.project ? `<span class="muted">${plural(g.activeTasks, 'active task')} kept</span>` : ''}</div>
    ${buckets.length ? `<table><thead><tr><th>Age</th><th>Task records</th><th>Workspaces</th><th>Space</th></tr></thead><tbody>
      ${buckets.map((b) => `<tr><td>${esc(b.label)}</td><td>${Number(b.tasks)}</td><td>${Number(b.workspaces)}</td><td>${esc(formatBytes(b.workspaceBytes))}</td></tr>`).join('')}
    </tbody></table>` : '<div class="muted">Nothing to delete here.</div>'}
    ${g.publishedForgotten?.length ? `<div class="pj-health" role="note"><b>${plural(g.publishedForgotten.length, 'published result')} will be forgotten.</b>
      Their branches stay in the repository; MAOP will no longer show them.<ul class="crit-list">
      ${g.publishedForgotten.map((r) => `<li>${esc(r.title)} ${r.branch ? `<span class="mono">${esc(r.branch)}</span>` : '<span class="muted">branch unknown</span>'}</li>`).join('')}</ul></div>` : ''}
    ${g.tasks.length ? `<details><summary>${plural(g.tasks.length, 'task record')} to delete</summary><ul class="crit-list">
      ${g.tasks.map((t) => `<li>${esc(t.title)} <span class="chip">${esc(t.state)}</span> ${timeSpan(t.updatedAt)}</li>`).join('')}</ul></details>` : ''}
    ${reclaim.length ? `<details><summary>${plural(reclaim.length, 'workspace')} to remove (${esc(formatBytes(g.reclaimableBytes))})</summary><ul class="crit-list">
      ${reclaim.map((w) => `<li class="mono">${esc(w.path)} <span class="muted">${esc(formatBytes(w.bytes))}${w.rescue?.length ? ` · first saves ${plural(w.rescue.length, 'commit')} into the project hub` : ''}</span></li>`).join('')}</ul></details>` : ''}
    ${g.skipped.length || kept.length ? `<details open><summary>Protected (${g.skipped.length + kept.length})</summary><ul class="crit-list">
      ${g.skipped.map((s) => `<li>${esc(s.title)} <span class="chip">${esc(s.state)}</span> — <span class="muted">${esc(s.reason)}</span></li>`).join('')}
      ${kept.map((w) => `<li><span class="mono">${esc(w.name)}</span> — <span class="muted">${esc(w.reason ?? '')}</span></li>`).join('')}
    </ul></details>` : ''}
  </div>`
}

function previewHtml(p) {
  if (!p) return ''
  const t = p.totals
  const workers = p.include.workers
    ? `<div class="rec"><div class="rec-head"><b>Stale worker entries</b><span class="muted">offline, last seen before ${timeSpan(p.workerCutoff, '')}</span></div>
        ${p.workers.length ? `<ul class="crit-list">${p.workers.map((w) => `<li class="mono">${esc(w.id)} ${timeSpan(w.heartbeatAt)} ${w.removable ? '' : `— <span class="muted">${esc(w.reason)}</span>`}</li>`).join('')}</ul>` : '<div class="muted">None.</div>'}</div>`
    : ''
  const nothing = t.tasks === 0 && t.workspaces === 0 && t.workers === 0
  return `
    <div class="cleanup-summary">
      <b>Preview</b> — ${p.project ? `project ${esc(p.project)}` : 'all projects'}, ${esc(p.states.join(', '))} before ${timeSpan(p.cutoff, '')}:
      ${plural(t.tasks, 'task record')} (${plural(t.rows, 'row')}), ${plural(t.workspaces, 'workspace')} (${esc(formatBytes(t.workspaceBytes))}), ${plural(t.workers, 'worker entry', 'worker entries')}.
      ${t.skipped + t.keptWorkspaces ? `${t.skipped + t.keptWorkspaces} protected.` : ''}
      ${nothing ? '<span class="muted">Nothing to clean up.</span>' : `<button class="danger" id="cl-apply">Apply…</button>`}
    </div>
    ${p.groups.map(groupHtml).join('')}
    ${workers}`
}

function appliedHtml(a) {
  if (!a) return ''
  return `<div class="rec" style="border-color:var(--ok)"><b>Cleaned up</b> ${plural(a.purge?.taskIds.length ?? 0, 'task record')},
    ${plural(a.removedWorkspaces.length, 'workspace')} (${esc(formatBytes(a.freedBytes))} freed), ${plural(a.removedWorkers.length, 'worker entry', 'worker entries')}.
    ${a.keptAtApply.length ? `<div class="muted">Kept on re-check: ${a.keptAtApply.map((k) => esc(`${k.path}: ${k.reason}`)).join('; ')}</div>` : ''}</div>`
}

/** The exact statement the confirmation shows (exported for tests). */
export function confirmationText(p) {
  const t = p.totals
  const lines = [`Delete ${plural(t.tasks, 'finished task record')} with all their history (${plural(t.rows, 'row')})`]
  if (p.include.workspaces) lines.push(`Remove ${plural(t.workspaces, 'workspace directory', 'workspace directories')} (${formatBytes(t.workspaceBytes)})`)
  if (p.include.workers) lines.push(`Remove ${plural(t.workers, 'stale worker entry', 'stale worker entries')}`)
  for (const g of p.groups) {
    for (const r of g.publishedForgotten ?? []) lines.push(`Forget published result "${r.title}"${r.branch ? ` (branch ${r.branch} stays in the repository)` : ' (its branch stays in the repository)'}`)
  }
  const kept = []
  for (const g of p.groups) {
    for (const s of g.skipped) kept.push(`${s.title}: ${s.reason}`)
    for (const w of g.workspaces) if (!w.reclaimable) kept.push(`${w.name}: ${w.reason}`)
    if (g.activeTasks) kept.push(`${plural(g.activeTasks, 'active task')} in ${g.name}`)
  }
  return { lines, kept }
}

function confirmApply(p) {
  return new Promise((resolve) => {
    const { lines, kept } = confirmationText(p)
    const dlg = document.createElement('dialog')
    dlg.className = 'ask'
    dlg.innerHTML = `
      <form method="dialog">
        <h2>Apply cleanup?</h2>
        <p>${p.project ? `Project <b>${esc(p.project)}</b>` : 'All projects'}, last updated before ${esc(new Date(p.cutoff).toLocaleString())}. This cannot be undone:</p>
        <ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
        <p><b>Protected — not touched:</b></p>
        <ul class="confirm-kept">${kept.length ? kept.slice(0, 30).map((k) => `<li>${esc(k)}</li>`).join('') + (kept.length > 30 ? `<li>…and ${kept.length - 30} more</li>` : '') : '<li>nothing in scope needed protecting</li>'}
          <li>pending decisions, unresolved external actions, results that link a kept task's output, any workspace holding the only copy of a commit, MAOP hubs and project checkouts</li></ul>
        <p class="muted">Everything is recomputed when you confirm; anything that changed since this preview is re-checked.</p>
        <div class="ask-actions">
          <button type="button" data-ask-cancel>Cancel</button>
          <button type="submit" class="danger">Delete</button>
        </div>
      </form>`
    document.body.appendChild(dlg)
    const done = (v) => {
      dlg.close?.()
      dlg.remove()
      resolve(v)
    }
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault()
      done(true)
    })
    dlg.querySelector('[data-ask-cancel]').addEventListener('click', () => done(false))
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault()
      done(false)
    })
    if (typeof dlg.showModal === 'function') dlg.showModal()
    else dlg.setAttribute('open', '')
  })
}

// ---------------------------------------------------------------------------

let root = null
let retention = null
let storage = null

function paint() {
  if (!root) return
  root.querySelector('#st-sizes').innerHTML = storageHtml(storage)
  root.querySelector('#st-retention').innerHTML = retentionHtml(retention)
  root.querySelector('#st-form').innerHTML = formHtml(retention?.projects ?? [])
  root.querySelector('#st-result').innerHTML = appliedHtml(lastApplied) + previewHtml(preview)
}

async function loadSizes() {
  const [s, r] = await Promise.all([api('/api/storage'), api('/api/retention')])
  storage = s
  retention = r
  paint()
}

async function runPreview() {
  if (busy) return
  busy = true
  root.querySelector('#st-result').innerHTML = '<div class="muted">Computing preview…</div>'
  try {
    preview = await api(`/api/cleanup/preview?${params()}`)
    preview.params = Object.fromEntries(params())
    lastApplied = null
  } catch {
    preview = null
  } finally {
    busy = false
    paint()
  }
}

async function runApply() {
  if (!preview || busy) return
  if (!(await confirmApply(preview))) return
  const by = await identity()
  if (!by) return
  busy = true
  try {
    const body = { ...preview.params, by }
    lastApplied = await api('/api/cleanup/apply', { body })
    toast('Cleanup applied', 'ok')
    preview = null
  } catch {
    /* toast shown */
  } finally {
    busy = false
  }
  await loadSizes().catch(() => paint())
}

async function saveRetention(projectId) {
  const input = projectId ? root.querySelector(`[data-ret-project="${CSS.escape(projectId)}"]`) : root.querySelector('#ret-global')
  const raw = input?.value.trim() ?? ''
  const days = raw === '' ? null : Number(raw)
  if (days !== null && (!Number.isInteger(days) || days < 1)) {
    toast('Days must be a whole number of at least 1, or blank')
    return
  }
  const by = await identity()
  if (!by) return
  try {
    await api('/api/retention', { method: 'PUT', body: { days, ...(projectId ? { project: projectId } : {}), by } })
    toast(projectId ? `Retention for ${projectId} saved` : 'Default retention saved', 'ok')
    retention = await api('/api/retention')
    paint()
  } catch {
    /* toast shown */
  }
}

async function saveRetentionPublished(includePublished) {
  const by = await identity()
  if (!by) return
  try {
    await api('/api/retention', { method: 'PUT', body: { includePublished, by } })
    toast(includePublished ? 'Retention will also forget published results' : 'Retention keeps published results', 'ok')
    retention = await api('/api/retention')
    paint()
  } catch {
    /* toast shown */
  }
}

function onChange(e) {
  const el = e.target
  if (el.id === 'ret-published') {
    saveRetentionPublished(el.checked)
    return
  }
  if (el.id === 'cl-project') form.project = el.value
  else if (el.id === 'cl-age') form.olderThan = el.value
  else if (el.dataset.clState) {
    if (el.checked) form.states.add(el.dataset.clState)
    else form.states.delete(el.dataset.clState)
  } else if (el.dataset.clInc) form[el.dataset.clInc] = el.checked
  else return
  preview = null // a preview always matches the form it is applied with
  root.querySelector('#st-result').innerHTML = appliedHtml(lastApplied)
}

function onClick(e) {
  if (e.target.closest('#cl-preview')) runPreview()
  else if (e.target.closest('#cl-apply')) runApply()
  else if (e.target.closest('#st-refresh')) loadSizes().catch(() => {})
  else {
    const save = e.target.closest('[data-ret-save]')
    if (save) saveRetention(save.dataset.retSave)
  }
}

/** Mount once per visit; live refreshes leave a mounted view alone. */
export async function renderStorage($view, isCurrent) {
  if ($view.querySelector('#storage-root')) return
  $view.innerHTML = `
  <div id="storage-root">
    <section class="rec"><div class="rec-head"><h2 class="view-h" style="margin:0">Storage</h2><button id="st-refresh">Refresh</button></div><div id="st-sizes"></div></section>
    <section class="rec"><h2 class="view-h">Retention</h2><div id="st-retention"></div></section>
    <section class="rec"><h2 class="view-h">Clean up</h2>
      <p class="muted" style="margin:0 0 8px">Preview what can go for one project or all, by age; nothing is deleted until you apply and confirm.
        Active work, pending decisions, results a kept task links, and any workspace holding the only copy of a commit are always kept.</p>
      <div id="st-form"></div><div id="st-result"></div></section>
  </div>`
  root = $view.querySelector('#storage-root')
  root.addEventListener('change', onChange)
  root.addEventListener('click', onClick)
  paint()
  try {
    await loadSizes()
  } catch {
    if (isCurrent()) paint()
  }
}
