// Projects: the repositories MAOP works in. Cards per project, the first-run
// Projects folder prompt, an Add project panel (Open / Clone / New) that
// previews every setup live before anything touches disk, settings (Projects
// folder, default project), and archive / rename / relink. Also owns the
// header project filter (localStorage 'maop.project', '' = all projects) that
// the other views pass to the server as ?project=.
//
// Fed by /api/projects*, /api/settings (server api.projects.ts), which call
// the same @maop/core rules as `maop projects`.

import { api, toast } from './api.js'
import { esc } from './util.js'
import { askText, identity } from './ui.js'

const FILTER_KEY = 'maop.project'
const PREVIEW_DEBOUNCE_MS = 300

let hooks = { onFilterChange: () => {}, onChanged: () => {} }
let filter = readFilter()
/** Active projects as last loaded, for the header filter and the New PRD picker. */
let known = []
let settingsCache = null

// Add-project panel state survives live refreshes (it is never re-rendered by them).
const add = { open: false, mode: 'open', fields: { open: {}, clone: {}, create: {} }, preview: null, seq: 0, timer: null, busy: false, error: null }

// ---------------------------------------------------------------------------
// Header project filter
// ---------------------------------------------------------------------------

function readFilter() {
  try {
    return localStorage.getItem(FILTER_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeFilter(v) {
  filter = v
  try {
    if (v) localStorage.setItem(FILTER_KEY, v)
    else localStorage.removeItem(FILTER_KEY)
  } catch {
    /* session-only filter */
  }
}

/** The selected project id, '' for all projects. */
export function currentProject() {
  return filter
}

/** `path` with ?project= (or &project=) when a project is selected. */
export function withProject(path) {
  if (!filter) return path
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(filter)}`
}

/** Active projects, as last loaded (id, name, path, …). */
export function knownProjects() {
  return known
}

export function cachedSettings() {
  return settingsCache
}

function paintFilter() {
  const sel = document.getElementById('projFilter')
  if (!sel) return
  // a selected project that was archived or forgotten falls back to all
  if (filter && known.length && !known.some((p) => p.id === filter)) {
    writeFilter('')
    hooks.onFilterChange()
  }
  const opts = [`<option value="">All projects</option>`, ...known.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)]
  const html = opts.join('')
  if (sel.dataset.html !== html) {
    sel.innerHTML = html
    sel.dataset.html = html
  }
  sel.value = filter
}

/** Load the active projects + settings (header filter, New PRD picker). */
export async function loadProjects() {
  const data = await api('/api/projects', { silent: true })
  known = data.projects ?? []
  settingsCache = data
  paintFilter()
  return data
}

export function initProjects(opts = {}) {
  hooks = { ...hooks, ...opts }
  const sel = document.getElementById('projFilter')
  if (sel) {
    sel.addEventListener('change', () => {
      writeFilter(sel.value)
      hooks.onFilterChange()
    })
  }
  // idempotent: a second init (module reload) replaces the first one's listeners
  for (const [type, fn] of globalThis.__maopProjectsListeners ?? []) document.removeEventListener(type, fn)
  globalThis.__maopProjectsListeners = [['click', onClick], ['input', onInput], ['change', onInput], ['submit', onSubmit]]
  for (const [type, fn] of globalThis.__maopProjectsListeners) document.addEventListener(type, fn)
  loadProjects().catch(() => {})
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

/** A modal confirmation. Resolves true when confirmed. `body` is trusted HTML (escape server text first). */
export function confirmDialog({ title, body, okLabel = 'OK', danger = false, okDisabled = false }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog')
    dlg.className = 'ask wide'
    dlg.setAttribute('aria-labelledby', 'cd-title')
    dlg.innerHTML = `
      <form method="dialog">
        <h2 id="cd-title">${esc(title)}</h2>
        <div class="cd-body">${body}</div>
        <div class="ask-actions">
          <button type="button" data-cd-cancel>Cancel</button>
          <button type="submit" class="${danger ? 'danger' : 'primary'}" ${okDisabled ? 'disabled' : ''}>${esc(okLabel)}</button>
        </div>
      </form>`
    document.body.appendChild(dlg)
    const opener = document.activeElement
    let settled = false
    const done = (v) => {
      if (settled) return
      settled = true
      dlg.close?.()
      dlg.remove()
      if (opener && document.contains(opener)) opener.focus?.({ preventScroll: true })
      resolve(v)
    }
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault()
      e.stopPropagation()
      done(true)
    })
    dlg.querySelector('[data-cd-cancel]').addEventListener('click', () => done(false))
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault()
      done(false)
    })
    if (typeof dlg.showModal === 'function') dlg.showModal()
    else dlg.setAttribute('open', '')
    ;(dlg.querySelector('[type=submit]:not([disabled])') ?? dlg.querySelector('[data-cd-cancel]')).focus()
  })
}

/** Problems with their hints, readable. */
export function problemsHtml(problems) {
  if (!problems?.length) return ''
  return `<ul class="pj-problems" role="alert">${problems.map((p) => `<li><b>${esc(p.message)}</b>${p.hint ? `<div class="muted">${esc(p.hint)}</div>` : ''}</li>`).join('')}</ul>`
}

function warningsHtml(warnings) {
  if (!warnings?.length) return ''
  return `<ul class="pj-warnings">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`
}

/** POST/PATCH/PUT JSON and return { status, body } without throwing on 4xx (problems are content, not toasts). */
export async function send(method, path, body) {
  let res
  try {
    res = await fetch(path, method === 'GET' ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  } catch {
    return { status: 0, body: { error: 'The orchestrator is not reachable. Is it running?' } }
  }
  let json = {}
  try {
    json = await res.json()
  } catch {
    json = { error: `${res.status} ${res.statusText}` }
  }
  return { status: res.status, body: json }
}

// ---------------------------------------------------------------------------
// Projects view
// ---------------------------------------------------------------------------

function cardHtml(p) {
  const repo = p.repo
  const head = repo && p.health !== 'missing' && p.health !== 'not-a-repo'
    ? (repo.hasCommits ? `<span class="mono">${esc(repo.branch ?? 'detached')}@${esc(repo.short)}</span>` : '<span class="muted">no commits yet</span>')
    : ''
  const health = p.health === 'missing' || p.health === 'not-a-repo' || p.health === 'no-commits'
    ? `<div class="pj-health" role="note"><b>${p.health === 'missing' ? 'Repository not found.' : p.health === 'not-a-repo' ? 'Not a repository.' : 'No commits yet.'}</b> ${esc(p.healthMessage ?? '')}</div>`
    : ''
  const dirty = repo && repo.dirtyCount > 0
    ? `<div class="pj-dirty">${repo.dirtyCount} uncommitted change${repo.dirtyCount === 1 ? '' : 's'} — not visible to agents</div>`
    : ''
  const archived = p.status === 'archived'
  return `
  <article class="pj-card${archived ? ' archived' : ''}${health ? ' unhealthy' : ''}" aria-labelledby="pj-${esc(p.id)}-h" data-project="${esc(p.id)}">
    <header class="pj-head">
      <h3 id="pj-${esc(p.id)}-h">${esc(p.name)}</h3>
      ${p.isDefault ? '<span class="pill pass">default</span>' : ''}
      ${archived ? '<span class="pill skipped">archived</span>' : ''}
    </header>
    <div class="pj-id muted mono">${esc(p.id)}</div>
    <div class="pj-path">${p.path ? `<span class="mono" title="${esc(p.path)}">${esc(p.displayPath)}</span>` : '<span class="muted">No repository — inline deliverables</span>'}</div>
    ${head ? `<div class="pj-head-line">${head}</div>` : ''}
    ${dirty}
    ${health}
    <div class="pj-counts muted">${p.unfinished} unfinished · ${p.prds ?? 0} PRD${(p.prds ?? 0) === 1 ? '' : 's'}${p.drafts ? ` (${p.drafts} draft${p.drafts === 1 ? '' : 's'})` : ''}</div>
    <div class="pj-actions">
      ${archived
        ? `<button type="button" class="sm" data-pj-act="unarchive" data-id="${esc(p.id)}">Unarchive</button>`
        : `${p.isDefault ? '' : `<button type="button" class="sm" data-pj-act="default" data-id="${esc(p.id)}">Make default</button>`}
           <button type="button" class="sm" data-pj-act="rename" data-id="${esc(p.id)}">Rename</button>
           <button type="button" class="sm" data-pj-act="relink" data-id="${esc(p.id)}">${p.path ? 'Relink' : 'Add repository'}</button>
           <button type="button" class="sm" data-pj-act="archive" data-id="${esc(p.id)}">Archive</button>`}
    </div>
  </article>`
}

function introHtml(data) {
  const hasRepo = (data.projects ?? []).some((p) => p.path)
  if (data.projectsFolder && hasRepo) return ''
  return `
  <section class="pj-intro" aria-labelledby="pj-intro-h">
    <h2 id="pj-intro-h">What is a project?</h2>
    <p>A project is a Git repository MAOP works in. Release a PRD into a project and agents branch from its
    <b>committed</b> HEAD; the verified result comes back as a branch in that repository. Opening a repository never moves,
    copies or changes it, and MAOP never overwrites a folder.</p>
    ${data.projectsFolder ? '' : `<p><b>First, choose a Projects folder</b> — where cloned and new projects go when you do not name a destination. You can change it any time.</p>
    <form class="pj-inline" data-pj-form="folder-intro">
      <label for="pj-folder-intro">Projects folder</label>
      <input type="text" id="pj-folder-intro" name="folder" value="${esc(data.suggestedProjectsFolder ?? '~/Projects')}" data-fkey="pj-folder-intro" autocomplete="off">
      <button type="submit" class="primary">Use this folder</button>
    </form>`}
  </section>`
}

function settingsHtml(data) {
  const active = (data.projects ?? []).filter((p) => p.status === 'active')
  return `
  <section class="pj-settings" aria-labelledby="pj-settings-h">
    <h2 class="view-h" id="pj-settings-h">Settings</h2>
    <form class="pj-inline" data-pj-form="folder">
      <label for="pj-folder">Projects folder</label>
      <input type="text" id="pj-folder" name="folder" value="${esc(data.projectsFolderDisplay ?? '')}" placeholder="${esc(data.suggestedProjectsFolder ?? '~/Projects')}" data-fkey="pj-folder" autocomplete="off">
      <button type="submit">Save</button>
      ${data.projectsFolder ? '<button type="button" class="link" data-pj-act="clear-folder">Clear</button>' : ''}
    </form>
    <form class="pj-inline" data-pj-form="default">
      <label for="pj-default">Default project</label>
      <select id="pj-default" name="project" data-fkey="pj-default">
        <option value="">None (use “${esc(data.fallbackProject)}”)</option>
        ${active.map((p) => `<option value="${esc(p.id)}" ${p.id === data.defaultProject ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
      </select>
      <button type="submit">Save</button>
      <span class="muted pj-note">Selected for new PRDs and intake when no project is named.</span>
    </form>
  </section>`
}

// -- add project panel -----------------------------------------------------------

const MODES = [
  { id: 'open', label: 'Open', blurb: 'An existing repository on this machine, used in place.' },
  { id: 'clone', label: 'Clone', blurb: 'Clone a repository URL into a destination or your Projects folder.' },
  { id: 'create', label: 'New', blurb: 'A fresh repository with an initial empty commit.' },
]

function addFieldsHtml() {
  const f = add.fields[add.mode]
  const input = (name, label, placeholder = '', hint = '') => `
    <div class="pj-field">
      <label for="pj-add-${name}">${esc(label)}</label>
      <input type="text" id="pj-add-${name}" name="${name}" value="${esc(f[name] ?? '')}" placeholder="${esc(placeholder)}" data-pj-field="${name}" autocomplete="off" spellcheck="false">
      ${hint ? `<div class="muted pj-hint">${esc(hint)}</div>` : ''}
    </div>`
  if (add.mode === 'open') return input('path', 'Repository path', '~/code/my-repo') + input('name', 'Name (optional)', 'the folder name')
  if (add.mode === 'clone') return input('url', 'Repository URL', 'https://github.com/owner/repo.git or git@host:owner/repo') + input('path', 'Destination (optional)', 'Projects folder / repo name') + input('name', 'Name (optional)', 'the repository name')
  return input('name', 'Name', 'my-idea') + input('path', 'Destination (optional)', 'Projects folder / name')
}

function previewHtml() {
  if (add.busy) {
    return `<div class="pj-progress" role="status"><span class="spinner" aria-hidden="true"></span> ${add.mode === 'clone' ? 'Cloning… a large repository can take a few minutes. You can leave this page; the project appears when the clone finishes.' : 'Setting up…'}</div>`
  }
  if (add.error) return `<div class="pj-preview failed">${problemsHtml(add.error.problems ?? [{ message: add.error.error ?? 'Setup failed' }])}</div>`
  const p = add.preview
  if (!p) return `<div class="pj-preview muted">Fill in the fields to see exactly what will happen.</div>`
  const where = p.path ? `<div><span class="muted">Path</span> <span class="mono">${esc(p.path)}</span>${p.pathSource === 'projects-folder' ? ' <span class="muted">(in your Projects folder)</span>' : ''}</div>` : ''
  const proj = p.existing
    ? `<div><span class="muted">Project</span> already registered as <b>${esc(p.existing.name)}</b></div>`
    : p.ok ? `<div><span class="muted">Project</span> <b>${esc(p.name)}</b> <span class="muted mono">(${esc(p.id)})</span></div>` : ''
  const base = p.repo?.isRepo && p.repo.head ? `<div><span class="muted">Base</span> <span class="mono">${esc(p.repo.branch ?? 'detached')}@${esc(p.repo.head.slice(0, 7))}</span></div>` : ''
  const actions = p.actions?.length ? `<div class="muted pj-will">Will:</div><ul class="pj-actions-list">${p.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''
  const suggest = p.suggestion ? `<button type="button" class="sm" data-pj-act="use-suggestion" data-path="${esc(p.suggestion.path)}">Use ${esc(p.suggestion.path)}</button>` : ''
  return `<div class="pj-preview ${p.ok ? 'ok' : 'failed'}">${proj}${where}${base}${actions}${warningsHtml(p.warnings)}${problemsHtml(p.problems)}${suggest}</div>`
}

function submitLabel() {
  if (add.preview?.existing && add.mode === 'open') return 'Select it'
  return add.mode === 'open' ? 'Open project' : add.mode === 'clone' ? 'Clone' : 'Create project'
}

function addPanelHtml() {
  if (!add.open) return `<button type="button" class="primary" data-pj-act="add-open" data-fkey="pj-add-open">Add project</button>`
  return `
  <section class="pj-add" aria-labelledby="pj-add-h">
    <div class="pj-add-head">
      <h2 id="pj-add-h">Add a project</h2>
      <button type="button" class="panel-close" data-pj-act="add-close" aria-label="Close">×</button>
    </div>
    <div class="pj-modes" role="radiogroup" aria-label="How to add it">
      ${MODES.map((m) => `<label class="pj-mode${m.id === add.mode ? ' on' : ''}"><input type="radio" name="pj-mode" value="${m.id}" ${m.id === add.mode ? 'checked' : ''} data-pj-mode><span><b>${esc(m.label)}</b><span class="muted">${esc(m.blurb)}</span></span></label>`).join('')}
    </div>
    <form data-pj-form="add" class="pj-add-form" aria-busy="${add.busy ? 'true' : 'false'}">
      <fieldset ${add.busy ? 'disabled' : ''}>${addFieldsHtml()}</fieldset>
      <div class="pj-preview-host" aria-live="polite">${previewHtml()}</div>
      <div class="ask-actions">
        <button type="button" data-pj-act="add-close">Cancel</button>
        <button type="submit" class="primary" ${add.busy || !add.preview?.ok ? 'disabled' : ''}>${esc(submitLabel())}</button>
      </div>
    </form>
  </section>`
}

function paintAdd() {
  const host = document.getElementById('pj-add-host')
  if (!host) return
  const active = document.activeElement
  const focusField = active && host.contains(active) ? active.getAttribute('data-pj-field') || (active.hasAttribute('data-pj-mode') ? 'mode' : null) : null
  const caret = focusField && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null
  host.innerHTML = addPanelHtml()
  if (focusField) {
    const el = focusField === 'mode' ? host.querySelector('[data-pj-mode]:checked') : host.querySelector(`[data-pj-field="${focusField}"]`)
    el?.focus({ preventScroll: true })
    if (caret && el?.setSelectionRange) el.setSelectionRange(caret[0], caret[1])
  }
}

/** Repaint only the preview + submit button (typing never loses focus). */
function paintPreview() {
  const host = document.querySelector('#pj-add-host .pj-preview-host')
  if (!host) return paintAdd()
  host.innerHTML = previewHtml()
  const btn = document.querySelector('#pj-add-host [data-pj-form="add"] [type=submit]')
  if (btn) {
    btn.disabled = add.busy || !add.preview?.ok
    btn.textContent = submitLabel()
  }
}

function addInput() {
  const f = add.fields[add.mode]
  return { mode: add.mode, path: f.path?.trim() || undefined, url: f.url?.trim() || undefined, name: f.name?.trim() || undefined }
}

function schedulePreview() {
  clearTimeout(add.timer)
  add.error = null
  add.timer = setTimeout(runPreview, PREVIEW_DEBOUNCE_MS)
}

async function runPreview() {
  const seq = ++add.seq
  const input = addInput()
  const empty = add.mode === 'open' ? !input.path : add.mode === 'clone' ? !input.url : !input.name && !input.path
  if (empty) {
    add.preview = null
    paintPreview()
    return
  }
  const r = await send('POST', '/api/projects/preview', input)
  if (seq !== add.seq) return // a newer keystroke won
  add.preview = r.status === 200 ? r.body : { ok: false, problems: r.body.problems ?? [{ message: r.body.error ?? 'Preview failed' }], actions: [], warnings: [] }
  paintPreview()
}

async function submitAdd() {
  if (add.busy || !add.preview?.ok) return
  const by = await identity()
  if (!by) return
  add.busy = true
  add.error = null
  paintAdd()
  const r = await send('POST', '/api/projects', { ...addInput(), by })
  add.busy = false
  if (r.status === 200 || r.status === 201) {
    const p = r.body.project
    toast(r.body.created ? `Added project ${p.name}` : `${p.name} is already a project`, 'ok')
    add.open = false
    add.preview = null
    add.fields = { open: {}, clone: {}, create: {} }
    await refresh()
    return
  }
  add.error = r.body
  add.preview = r.body.preview ?? add.preview
  paintAdd()
}

// -- render --------------------------------------------------------------------

let lastData = null
let $root = null

async function refresh() {
  hooks.onChanged()
  if ($root && document.contains($root)) await renderProjectsView($root.parentElement, () => true)
  else await loadProjects().catch(() => {})
}

export async function renderProjectsView($view, isCurrent) {
  const data = await api('/api/projects?all=1')
  if (!isCurrent()) return
  lastData = data
  known = (data.projects ?? []).filter((p) => p.status === 'active')
  settingsCache = data
  paintFilter()
  // The skeleton (and the Add panel inside it) is built once; live refreshes
  // repaint only the cards, the intro and the settings the owner is not editing.
  if (!$root || !$view.contains($root)) {
    $view.innerHTML = `
      <div class="pj-view" id="pj-root">
        <div class="pj-bar"><h2 class="view-h">Projects</h2><div id="pj-add-host"></div></div>
        <div id="pj-intro-host"></div>
        <div id="pj-cards-host"></div>
        <div id="pj-settings-host"></div>
      </div>`
    $root = document.getElementById('pj-root')
    paintAdd()
  }
  const editing = (id) => document.activeElement && document.getElementById(id)?.contains(document.activeElement)
  if (!editing('pj-intro-host')) document.getElementById('pj-intro-host').innerHTML = introHtml(data)
  const active = (data.projects ?? []).filter((p) => p.status === 'active')
  const archived = (data.projects ?? []).filter((p) => p.status === 'archived')
  const cardsHost = document.getElementById('pj-cards-host')
  const archOpen = cardsHost.querySelector('details.pj-archived')?.open ?? false
  cardsHost.innerHTML = `
    ${active.length ? `<div class="pj-grid">${active.map(cardHtml).join('')}</div>` : '<div class="empty">No active projects. Add one to get started.</div>'}
    ${archived.length ? `<details class="pj-archived" ${archOpen ? 'open' : ''}><summary>Archived (${archived.length})</summary><div class="pj-grid">${archived.map(cardHtml).join('')}</div></details>` : ''}`
  if (!editing('pj-settings-host')) document.getElementById('pj-settings-host').innerHTML = settingsHtml(data)
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function projectById(id) {
  return (lastData?.projects ?? []).find((p) => p.id === id) ?? known.find((p) => p.id === id)
}

async function onAction(act, el) {
  const id = el.dataset.id
  const p = id ? projectById(id) : null
  if (act === 'add-open') {
    add.open = true
    paintAdd()
    document.querySelector('#pj-add-host [data-pj-field]')?.focus()
    return
  }
  if (act === 'add-close') {
    add.open = false
    add.error = null
    paintAdd()
    document.querySelector('[data-pj-act="add-open"]')?.focus()
    return
  }
  if (act === 'use-suggestion') {
    add.fields[add.mode].path = el.dataset.path
    paintAdd()
    runPreview()
    return
  }
  if (act === 'clear-folder') return saveSettings({ projectsFolder: null })
  if (!p) return
  const by = await identity()
  if (!by) return
  if (act === 'default') return saveSettings({ defaultProject: p.id }, by)
  if (act === 'rename') {
    const name = await askText({ title: `Rename ${p.name}`, label: 'Display name (the id and all history stay the same)', value: p.name, required: true, okLabel: 'Rename' })
    if (!name || name === p.name) return
    const r = await send('PATCH', `/api/projects/${encodeURIComponent(p.id)}`, { name, by })
    if (r.status !== 200) return toast(r.body.error ?? 'Rename failed')
    toast(`Renamed to ${name}`, 'ok')
    return refresh()
  }
  if (act === 'relink') {
    const path = await askText({
      title: p.path ? `Relink ${p.name}` : `Add a repository to ${p.name}`,
      label: p.path ? 'Where the repository is now' : 'Path to the repository (history stays with this project)',
      value: p.path ? p.displayPath : '',
      required: true,
      okLabel: 'Preview',
    })
    if (!path) return
    const pre = await send('PATCH', `/api/projects/${encodeURIComponent(p.id)}`, { path, dryRun: true, by })
    const pv = pre.body.preview
    if (!pv) return toast(pre.body.error ?? 'Preview failed')
    const ok = await confirmDialog({
      title: p.path ? `Relink ${p.name}` : `Add a repository to ${p.name}`,
      body: `<div class="mono">${esc(pv.path ?? path)}</div>${pv.actions.length ? `<ul>${pv.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}${warningsHtml(pv.warnings)}${problemsHtml(pv.problems)}`,
      okLabel: 'Relink',
      okDisabled: !pv.ok,
    })
    if (!ok) return
    const r = await send('PATCH', `/api/projects/${encodeURIComponent(p.id)}`, { path, by })
    if (r.status !== 200) return toast(r.body.error ?? 'Relink failed')
    toast(`${p.name} now points at ${r.body.project.displayPath}`, 'ok')
    return refresh()
  }
  if (act === 'archive') {
    const blocked = p.unfinished > 0
    const ok = await confirmDialog({
      title: `Archive ${p.name}?`,
      body: `<p>It leaves the active view and the worker pool stops serving it. Every record and its history are kept, and nothing on disk is touched. You can unarchive it any time.</p>
        ${blocked ? problemsHtml([{ message: `${p.name} has ${p.unfinished} unfinished task${p.unfinished === 1 ? '' : 's'}, so it cannot be archived yet.`, hint: 'Finish or cancel that work first; archiving never stops running work.' }]) : ''}`,
      okLabel: 'Archive',
      danger: true,
      okDisabled: blocked,
    })
    if (!ok) return
    const r = await send('POST', `/api/projects/${encodeURIComponent(p.id)}/archive`, { by })
    if (r.status !== 200) return toast(r.body.error ?? 'Archive failed')
    toast(`Archived ${p.name}`, 'ok')
    return refresh()
  }
  if (act === 'unarchive') {
    const r = await send('POST', `/api/projects/${encodeURIComponent(p.id)}/unarchive`, { by })
    if (r.status !== 200) return toast(r.body.error ?? 'Unarchive failed')
    toast(`${p.name} is active again`, 'ok')
    return refresh()
  }
}

async function saveSettings(patch, by) {
  by = by ?? (await identity())
  if (!by) return
  const r = await send('PUT', '/api/settings', { ...patch, by })
  if (r.status !== 200) {
    toast(r.body.error ?? 'Could not save the setting')
    return
  }
  for (const w of r.body.warnings ?? []) toast(w, 'ok')
  if ('projectsFolder' in patch) toast(r.body.projectsFolder ? `Projects folder: ${r.body.projectsFolderDisplay}` : 'Projects folder cleared', 'ok')
  if ('defaultProject' in patch) toast(r.body.defaultProject ? `Default project: ${r.body.defaultProject}` : 'Default project cleared', 'ok')
  if (document.activeElement && document.getElementById('pj-root')?.contains(document.activeElement)) document.activeElement.blur()
  if (add.open) schedulePreview()
  await refresh()
}

function onClick(e) {
  const el = e.target.closest('[data-pj-act]')
  if (!el) return
  onAction(el.dataset.pjAct, el).catch(() => {})
}

function onInput(e) {
  const t = e.target
  if (!(t instanceof HTMLElement) || !t.closest('#pj-add-host')) return
  if (t.hasAttribute('data-pj-mode')) {
    if (e.type !== 'change') return
    add.mode = t.value
    add.preview = null
    add.error = null
    paintAdd()
    schedulePreview()
    return
  }
  const field = t.getAttribute('data-pj-field')
  if (!field || e.type !== 'input') return
  add.fields[add.mode][field] = t.value
  schedulePreview()
}

function onSubmit(e) {
  const form = e.target.closest?.('[data-pj-form]')
  if (!form) return
  e.preventDefault()
  const kind = form.dataset.pjForm
  if (kind === 'add') return void submitAdd().catch(() => {})
  if (kind === 'folder' || kind === 'folder-intro') {
    const v = form.querySelector('[name=folder]').value.trim()
    return void saveSettings({ projectsFolder: v || null }).catch(() => {})
  }
  if (kind === 'default') return void saveSettings({ defaultProject: form.querySelector('[name=project]').value || null }).catch(() => {})
}

// for tests
export const _internal = { add }
