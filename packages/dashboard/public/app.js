// MAOP control dashboard. Static ES module, no build step, no frameworks.
// Philosophy: humans passively observe; what needs the owner (decisions and
// required acknowledgments) is the only loud thing on the page.
//
// Addresses (all deep-linkable, all survive a reload):
//   #board  #prd  #prd/<id>  #decisions  #decisions/<id>  #workers  #roles  #metrics
//   #board/history (finished work and archived projects too)  #workers/offline  #storage
//   any of them + ?task=<id> (task detail) or ?result=<deliveryId> (a verified version)
//   #task/<id> lands on that task inside its PRD

import { api, net, toast } from './api.js'
import { esc, hasData, jsonDetails, relTime, shortId, timeSpan } from './util.js'
import { askText, findByKey, identity, needsYouHtml, poolBannerHtml, preserveUi, stateTag, statusLine, statusTag, STATUS_CLS } from './ui.js'
import { focusDecision, initDecisions, renderDecisions } from './decisions.js'
import { initPrd, prdCardsHtml, renderPrdView } from './prd.js'
import { renderStorage } from './cleanup.js'

// ---------------------------------------------------------------------------
// State groupings
// ---------------------------------------------------------------------------

const COLUMNS = [
  { name: 'Queued', states: ['intake', 'tasked', 'planning', 'ready'], cls: '' },
  { name: 'Running', states: ['executing'], cls: '' },
  { name: 'Review', states: ['delivered', 'verifying'], cls: '' },
  { name: 'Verified', states: ['verified', 'presented'], cls: '' },
  // 'Done / Ended' holds every quiet terminal state: canceled and superseded
  // tasks stay visible (cards carry their state tag) instead of vanishing.
  { name: 'Done / Ended', states: ['done', 'canceled', 'superseded'], cls: '' },
  { name: 'Needs attention', states: ['blocked', 'awaiting_approval', 'failed'], cls: 'attention-col' },
]

/** A presented task that requires acknowledgment is waiting on the owner, not verified-and-quiet. */
function columnOf(t) {
  if (t.state === 'presented' && t.requiresAck) return COLUMNS.at(-1)
  return COLUMNS.find((c) => c.states.includes(t.state)) ?? COLUMNS[0]
}

const SUMMARY_GROUPS = [
  { key: 'queued', label: 'queued', states: ['intake', 'tasked', 'planning', 'ready'], hot: false },
  { key: 'active', label: 'active', states: ['executing', 'delivered', 'verifying'], hot: false },
  { key: 'attention', label: 'attention', states: ['blocked', 'awaiting_approval'], hot: true },
  { key: 'done', label: 'done', states: ['done'], hot: false },
  { key: 'failed', label: 'failed', states: ['failed'], hot: false },
]

const TERMINAL = new Set(['done', 'failed', 'canceled', 'superseded'])
const VIEWS = ['board', 'prd', 'decisions', 'workers', 'roles', 'metrics', 'storage']

// Views are active by default; a remembered toggle (localStorage) adds the
// rest, reflected in the address as an argument: #board/history, #workers/offline.
const VIEW_TOGGLES = { board: { arg: 'history', key: 'maop.history' }, workers: { arg: 'offline', key: 'maop.showOffline' } }

function storedFlag(key) {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function setStoredFlag(key, on) {
  try {
    if (on) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch {
    /* no storage: the address still carries it */
  }
}

function toggleHtml(view, on, label) {
  return `<button class="view-toggle${on ? ' on' : ''}" data-view-toggle="${esc(view)}" aria-pressed="${on}">${esc(label)}</button>`
}

// ---------------------------------------------------------------------------
// App state + routing
// ---------------------------------------------------------------------------

const state = {
  view: 'board',
  route: { view: 'board', arg: null, task: null, result: null },
  openTaskId: null,
  openResultId: null,
  connected: null, // null until the stream first answers
}

const $view = document.getElementById('view')
const $panel = document.getElementById('panel')
const $backdrop = document.getElementById('backdrop')
const $chips = document.getElementById('chips')
const $decBadge = document.getElementById('decBadge')
const $nyChip = document.getElementById('nyChip')
const $connDot = document.getElementById('connDot')
const $connLabel = document.getElementById('connLabel')
const $conn = document.getElementById('conn')

// Render epochs guard against a slow response overwriting a newer render.
let viewEpoch = 0
let detailEpoch = 0

function parseRoute() {
  const raw = location.hash.replace(/^#/, '')
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const params = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1))
  const [head, ...rest] = path.split('/')
  let arg = null
  try {
    arg = rest.length && rest.join('/') ? decodeURIComponent(rest.join('/')) : null
  } catch {
    arg = null
  }
  let view = head === 'map' ? 'prd' : head
  if (view !== 'task' && !VIEWS.includes(view)) view = 'board'
  return { view, arg, task: params.get('task'), result: params.get('result') }
}

function baseHash(r = state.route) {
  return r.view + (r.arg ? `/${encodeURIComponent(r.arg)}` : '')
}

/** A link to a task's detail, on top of the current view. */
function taskHref(id) {
  return `#${baseHash()}?task=${encodeURIComponent(id)}`
}

/** A link to one exact verified version, on top of the current view. */
function resultHref(id) {
  return `#${baseHash()}?result=${encodeURIComponent(id)}`
}

function openTask(id) {
  location.hash = taskHref(id)
}

// ---------------------------------------------------------------------------
// Summary header
// ---------------------------------------------------------------------------

async function refreshSummary() {
  const s = await api('/api/summary')
  const byState = s.tasksByState ?? {}
  const count = (states) => states.reduce((n, st) => n + (byState[st] ?? 0), 0)

  $chips.innerHTML = SUMMARY_GROUPS.map((g) => {
    const n = count(g.states)
    const hot = g.hot && n > 0 ? ' hot' : ''
    return `<span class="chip-sum${hot}">${esc(g.label)} <b>${n}</b></span>`
  }).join('')
    + `<span class="chip-sum" title="workers online / total">workers <b>${Number(s.workers?.online ?? 0)}/${Number(s.workers?.total ?? 0)}</b></span>`

  const pending = Number(s.pendingDecisions ?? 0)
  const needsYou = Number(s.needsYou ?? pending)
  $decBadge.textContent = String(pending)
  $decBadge.classList.toggle('hidden', pending === 0)
  $nyChip.querySelector('b').textContent = String(needsYou)
  $nyChip.classList.toggle('hidden', needsYou === 0)
  $nyChip.title = `${pending} decision${pending === 1 ? '' : 's'}, ${Number(s.awaitingAck ?? 0)} acknowledgment${Number(s.awaitingAck ?? 0) === 1 ? '' : 's'}`
  document.title = needsYou > 0 ? `(${needsYou}) MAOP` : 'MAOP'
}

// ---------------------------------------------------------------------------
// Board view
// ---------------------------------------------------------------------------

function taskCard(t) {
  const isPrd = t.prd && t.prd.id === t.id
  const s = t.status
  return `
  <a class="card ${STATUS_CLS[s?.kind] ?? ''}" href="${esc(taskHref(t.id))}" data-fkey="card:${esc(t.id)}">
    <div class="card-title">${isPrd ? '<span class="chip prd-chip">PRD</span> ' : ''}${esc(t.title)}</div>
    ${t.prd && !isPrd ? `<div class="card-prd muted">in ${esc(t.prd.title)}</div>` : ''}
    ${s ? `<div class="card-status">${statusTag(s)}${s.reason ? ` <span class="muted">${esc(s.reason)}</span>` : ''}</div>` : ''}
    <div class="card-meta">
      ${stateTag(t.state, t.requiresAck)}
      ${t.role ? `<span class="chip">${esc(t.role)}</span>` : ''}
      <span title="attempt">${Number(t.attempts)}/${Number(t.maxAttempts)}</span>
      ${timeSpan(t.createdAt)}
    </div>
  </a>`
}

async function renderBoard(epoch) {
  const showHistory = state.route.arg === 'history'
  const b = await api(showHistory ? '/api/board?history=1' : '/api/board')
  if (epoch !== viewEpoch || state.view !== 'board') return
  const tasks = b.tasks ?? []
  const hiddenN = Number(b.hidden?.finished ?? 0) + Number(b.hidden?.archived ?? 0)
  const toolbar = `<div class="view-toolbar">${toggleHtml('board', showHistory, showHistory ? 'Hide history' : `Show history${hiddenN ? ` (${hiddenN})` : ''}`)}
    <span class="muted">${showHistory ? 'All work, finished and archived projects included' : 'Current work and anything finished in the last day'}${b.hidden?.archived ? ` · ${Number(b.hidden.archived)} in archived projects hidden` : ''}</span></div>`
  if (tasks.length === 0) {
    $view.innerHTML = `${needsYouHtml(b.needsYou, { taskHref })}${poolBannerHtml(b.pool, { taskHref })}${toolbar}<div class="empty">${hiddenN && !showHistory
      ? `No current work. ${hiddenN} finished task${hiddenN === 1 ? ' is' : 's are'} in history.`
      : 'No tasks yet. Release a PRD with <code>npm run maop -- intake &lt;file&gt; --dispatch</code>, or create a task with <code>npm run maop -- task create</code>.'}</div>`
    return
  }
  const byCol = new Map(COLUMNS.map((c) => [c, []]))
  for (const t of tasks) byCol.get(columnOf(t)).push(t)
  preserveUi($view, () => {
    $view.innerHTML = `
    ${needsYouHtml(b.needsYou, { taskHref })}
    ${poolBannerHtml(b.pool, { taskHref })}
    ${toolbar}
    ${b.prds?.length ? `<section class="board-prds" aria-labelledby="prds-h"><h2 class="view-h" id="prds-h">PRDs</h2>${prdCardsHtml([...b.prds].reverse())}</section>` : ''}
    <div class="board">${COLUMNS.map((col) => {
      const items = byCol.get(col)
      return `
      <section class="col ${col.cls}" aria-label="${esc(col.name)}">
        <h2>${esc(col.name)} <span class="col-count">${items.length}</span></h2>
        ${items.map(taskCard).join('') || `<div class="muted" style="font-size:12px;padding:2px">—</div>`}
      </section>`
    }).join('')}</div>`
  })
}

// ---------------------------------------------------------------------------
// Decision inbox (decisions.js keeps unsent notes across live refreshes)
// ---------------------------------------------------------------------------

async function renderDecisionsView(epoch) {
  await renderDecisions($view, () => epoch === viewEpoch && state.view === 'decisions')
}

// ---------------------------------------------------------------------------
// PRD progress view (prd.js)
// ---------------------------------------------------------------------------

async function renderPrd(epoch) {
  await renderPrdView($view, state.route.arg, () => epoch === viewEpoch && state.view === 'prd')
}

// ---------------------------------------------------------------------------

// A pool-managed worker registers as 'agent:pool-<n>' (harness --id pool-<n>).
function isPoolWorker(id) {
  return String(id ?? '').startsWith('agent:pool-')
}

function poolPanel(p) {
  if (!p || !p.enabled) return ''
  const managed = Array.isArray(p.managed) ? p.managed.length : 0
  const blocked = p.blocked
    ? `<div class="rec" style="border-color:var(--attention);margin-top:8px"><b>Blocked:</b> ${esc(p.blocked)}</div>`
    : ''
  // Work that no online worker and no worker the pool could start can take:
  // starting more workers would not help, so say what configuration is missing.
  const unservable = Array.isArray(p.unservable) && p.unservable.length
    ? `<div class="rec" style="border-color:var(--attention);margin-top:8px">
        <b>Waiting work no worker can take (${p.unservable.length})</b>
        <ul class="crit-list">${p.unservable.map((u) => `
          <li><button class="link" data-open-task="${esc(u.taskId)}">${esc(u.title)}</button>
            <span class="chip">${esc(u.step)}</span> <span class="chip">${esc(u.role)}</span>
            <div style="font-size:13px">${esc(u.missing)}</div></li>`).join('')}
        </ul>
      </div>`
    : ''
  return `
  <div class="rec" style="margin-bottom:12px">
    <div class="rec-head">
      <b>Worker pool</b>
      <span class="chip" title="pool-managed workers running / limit">${managed}/${Number(p.maxWorkers)} managed</span>
      <span class="chip" title="runner spawned workers use">runner: ${esc(p.runner ?? '—')}</span>
      ${p.blocked ? `<span class="tag g-attention">blocked</span>` : ''}
      ${unservable ? `<span class="tag g-attention">needs configuration</span>` : ''}
    </div>
    ${blocked}
    ${unservable}
  </div>`
}

async function renderWorkers(epoch) {
  const [workers, pool] = await Promise.all([
    api('/api/workers'),
    api('/api/pool', { silent: true }).catch(() => null),
  ])
  if (epoch !== viewEpoch || state.view !== 'workers') return
  const showOffline = state.route.arg === 'offline'
  const offlineN = workers.filter((w) => w.status !== 'online').length
  const toolbar = offlineN || showOffline
    ? `<div class="view-toolbar">${toggleHtml('workers', showOffline, showOffline ? 'Hide offline' : `Show offline (${offlineN})`)}
        <a href="#storage" class="muted">Remove stale entries in Storage</a></div>`
    : ''
  const shown = showOffline ? workers : workers.filter((w) => w.status === 'online')
  if (!workers.length) {
    const empty = pool?.enabled
      ? `<div class="empty">No workers yet — the pool starts them as work becomes claimable.</div>`
      : `<div class="empty">No workers registered. Start one with <code>npm run maop -- worker --roles planner,implementer,verifier</code>.</div>`
    $view.innerHTML = poolPanel(pool) + empty
    return
  }
  if (!shown.length) {
    $view.innerHTML = `${poolPanel(pool)}${toolbar}<div class="empty">No workers online.</div>`
    return
  }
  $view.innerHTML = `
  ${poolPanel(pool)}
  ${toolbar}
  <div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>Name</th><th>ID</th><th>Roles</th><th>Runner</th><th>Last heartbeat</th><th>Started</th></tr></thead>
    <tbody>${shown.map((w) => `
      <tr>
        <td><span class="status-dot ${w.status === 'online' ? 'online' : ''}"></span>${esc(w.status)}</td>
        <td>${esc(w.name)}${isPoolWorker(w.id) ? ` <span class="pill skipped" title="started and managed by the worker pool">pool</span>` : ''}
          ${w.needsUpgrade ? `<div style="font-size:12px;color:var(--attention)">${esc(w.needsUpgrade.message)} (pinned: ${esc(w.needsUpgrade.roles.join(', '))})</div>` : ''}</td>
        <td class="mono" title="${esc(w.id)}">${esc(shortId(w.id))}</td>
        <td>${(w.roles ?? []).map((r) => `<span class="chip">${esc(r)}</span>`).join(' ')}</td>
        <td>${esc(w.runner)}</td>
        <td>${timeSpan(w.heartbeatAt, '')}</td>
        <td>${timeSpan(w.startedAt, '')}</td>
      </tr>`).join('')}
    </tbody>
  </table></div>`
}

// ---------------------------------------------------------------------------
// Roles view
// ---------------------------------------------------------------------------

async function renderRoles(epoch) {
  const roles = await api('/api/roles')
  if (epoch !== viewEpoch || state.view !== 'roles') return
  if (!roles.length) {
    $view.innerHTML = `<div class="empty">No roles in the catalog yet.</div>`
    return
  }
  $view.innerHTML = `
  <div class="table-wrap"><table>
    <thead><tr><th>Role</th><th>Description</th><th>Model</th><th>Verify role</th><th>Version</th><th></th></tr></thead>
    <tbody>${roles.map((r) => `
      <tr>
        <td><b>${esc(r.name)}</b></td>
        <td>${esc(r.description ?? '')}</td>
        <td class="mono">${esc(r.model ?? '—')}</td>
        <td>${esc(r.verifyRole ?? '—')}</td>
        <td class="mono" title="${esc(r.version ?? '')}">${esc(shortId(r.version ?? ''))}</td>
        <td>${r.pinned ? `<span class="pill pass">pinned</span>` : `<span class="pill skipped">unpinned</span>`}</td>
      </tr>`).join('')}
    </tbody>
  </table></div>`
}

// ---------------------------------------------------------------------------
// Metrics view
// ---------------------------------------------------------------------------

const RUN_STATUS_CLS = {
  delivered: 'g-done',
  blocked: 'g-attention', awaiting_approval: 'g-attention', scope_mismatch: 'g-attention',
  failed: 'g-failed',
  stale: 'g-queued', released: 'g-queued', expired: 'g-queued',
}

function runStatusTag(r) {
  const status = String(r?.outcomeStatus ?? '?')
  const cls = RUN_STATUS_CLS[status] ?? ''
  const tag = `<span class="tag ${cls}">${esc(status.replace(/_/g, ' '))}</span>`
  return r?.transition ? `${tag} <span class="mono muted run-transition">${esc(r.transition)}</span>` : tag
}

function fmtCost(v) {
  return v == null || Number.isNaN(Number(v)) ? '—' : `$${Number(v).toFixed(4)}`
}

function fmtInt(v) {
  return v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toLocaleString()
}

function runClock(iso) {
  const t = Date.parse(iso ?? '')
  if (Number.isNaN(t)) return '—'
  return `<span title="${esc(iso)}">${esc(new Date(t).toTimeString().slice(0, 8))}</span>`
}

function runRow(r, withTask) {
  const dur = r.durationMs == null ? '—' : `${(Number(r.durationMs) / 1000).toFixed(1)}s`
  return `
      <tr>
        <td class="mono">${runClock(r.createdAt)}</td>
        ${withTask ? `<td><button class="link mono" data-open-task="${esc(r.taskId)}">${esc(shortId(r.taskId ?? ''))}</button></td>` : ''}
        <td>${esc(r.step)}</td>
        <td>${esc(r.role)}</td>
        <td class="mono">${esc(r.model ?? r.runner ?? '—')}</td>
        <td class="num">${fmtInt(r.inputTokens)} / ${fmtInt(r.outputTokens)}</td>
        <td class="num">${fmtCost(r.costUsd)}</td>
        <td class="num">${esc(dur)}</td>
        <td>${runStatusTag(r)}</td>
      </tr>`
}

function runsTable(runs, { withTask = true } = {}) {
  return `
  <div class="table-wrap"><table>
    <thead><tr><th>Time</th>${withTask ? '<th>Task</th>' : ''}<th>Step</th><th>Role</th><th>Model</th><th>Tokens in/out</th><th>Cost</th><th>Duration</th><th>Outcome</th></tr></thead>
    <tbody>${runs.map((r) => runRow(r, withTask)).join('')}</tbody>
  </table></div>`
}

async function renderMetrics(epoch) {
  const m = await api('/api/metrics')
  if (epoch !== viewEpoch || state.view !== 'metrics') return
  const roles = Array.isArray(m?.roles) ? m.roles : []
  const runs = Array.isArray(m?.recentRuns) ? m.recentRuns : []
  if (!roles.length && !runs.length) {
    $view.innerHTML = `<div class="empty">No runs recorded yet — telemetry appears once workers execute tasks.</div>`
    return
  }
  const totals = roles.reduce((acc, r) => ({
    cost: acc.cost + Number(r.totalCostUsd ?? 0),
    tokens: acc.tokens + Number(r.totalInputTokens ?? 0) + Number(r.totalOutputTokens ?? 0),
    runs: acc.runs + Number(r.runs ?? 0),
    delivered: acc.delivered + Number(r.delivered ?? 0),
  }), { cost: 0, tokens: 0, runs: 0, delivered: 0 })
  $view.innerHTML = `
  <div class="stat-row">
    <div class="stat-card"><div class="stat-val">${esc(fmtCost(totals.cost))}</div><div class="stat-label">total cost</div></div>
    <div class="stat-card"><div class="stat-val">${esc(fmtInt(totals.tokens))}</div><div class="stat-label">tokens in+out</div></div>
    <div class="stat-card"><div class="stat-val">${Number(totals.runs)}</div><div class="stat-label">runs</div></div>
    <div class="stat-card"><div class="stat-val">${Number(totals.delivered)}</div><div class="stat-label">delivered</div></div>
  </div>
  <section class="metrics-sec">
    <h2 class="metrics-h">By role</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Role</th><th>Version</th><th>Runs</th><th>Delivered</th><th>Verify pass/fail</th><th>Stale/rel/exp</th><th>Cost</th><th>Cost per delivered</th></tr></thead>
      <tbody>${roles.map((r) => `
        <tr>
          <td><b>${esc(r.role)}</b></td>
          <td class="mono" title="${esc(r.roleVersion ?? '')}">${esc(String(r.roleVersion ?? '—').slice(0, 8))}</td>
          <td class="num">${Number(r.runs ?? 0)}</td>
          <td class="num">${Number(r.delivered ?? 0)}</td>
          <td class="num">${Number(r.verifyPass ?? 0)} / ${Number(r.verifyFail ?? 0)}</td>
          <td class="num">${Number(r.staleOrReleased ?? 0)}</td>
          <td class="num">${esc(fmtCost(r.totalCostUsd))}</td>
          <td class="num">${esc(fmtCost(r.costPerDelivered))}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>
  </section>
  <section class="metrics-sec">
    <h2 class="metrics-h">Recent runs</h2>
    ${runs.length ? runsTable(runs) : `<div class="empty">No runs recorded yet — telemetry appears once workers execute tasks.</div>`}
  </section>`
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Task detail (slide-over)
// ---------------------------------------------------------------------------

function section(title, inner) {
  return `<section class="dsec"><h3>${esc(title)}</h3>${inner}</section>`
}

function kvRows(pairs) {
  const rows = pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`) // values are pre-escaped html
    .join('')
  return rows ? `<dl class="kv">${rows}</dl>` : ''
}

function renderScope(scope) {
  if (!hasData(scope)) return `<span class="muted">—</span>`
  return kvRows(Object.entries(scope).map(([k, v]) => [
    k,
    Array.isArray(v) ? v.map((x) => `<span class="mono">${esc(x)}</span>`).join(', ') : v !== null && typeof v === 'object' ? jsonDetails(v, 'details') : esc(String(v)),
  ]))
}

function renderLinks(a, linked) {
  if (!Array.isArray(a.links) || !a.links.length) return ''
  return `
    <div style="margin-top:8px"><b>Finished work (${a.links.length})</b></div>
    ${a.links.map((l) => {
      const target = linked?.[l.deliveryId]
      const content = target?.artifact?.content
      return `
      <div class="rec" style="margin-top:6px">
        <div class="rec-head">
          <button class="link" data-open-task="${esc(l.taskId)}">${esc(l.title)}</button>
          <span class="pill pass" title="verification ${esc(l.verificationId)}">verified</span>
          <span class="muted" style="font-size:12px">attempt ${Number(l.attempt)} · rev ${Number(l.revision)}</span>
          <a class="mono" style="font-size:12px" href="${esc(l.href)}" target="_blank" rel="noopener">${esc(shortId(l.deliveryId))}</a>
        </div>
        <div>${esc(l.summary)}</div>
        ${content ? `<pre style="white-space:pre-wrap;margin:6px 0 0">${esc(content)}</pre>` : ''}
      </div>`
    }).join('')}`
}

function renderDelivery(d, linked) {
  const a = d.artifact ?? { kind: 'none', summary: '' }
  const git = a.kind === 'git'
    ? kvRows([
        ['repo', a.repo ? `<span class="mono">${esc(a.repo)}</span>` : undefined],
        ['branch', a.branch ? `<span class="mono">${esc(a.branch)}</span>` : undefined],
        ['commit', a.commit ? `<span class="mono">${esc(a.commit)}</span>` : undefined],
      ])
    : ''
  const checks = (d.checks ?? []).map(
    (c) => `<span class="pill ${esc(c.status)}" title="${esc(c.detail ?? '')}">${esc(c.name)}</span>`,
  ).join('')
  const unresolved = (d.unresolved ?? []).length
    ? `<ul class="unresolved">${d.unresolved.map((u) => `<li>${esc(u)}</li>`).join('')}</ul>`
    : ''
  return `
  <div class="rec">
    <div class="rec-head">
      <span class="chip">${esc(a.kind)}</span>
      <span>attempt ${Number(d.attempt)}</span>
      <span class="muted" style="font-size:12px">by ${esc(d.createdBy)}</span>
      ${timeSpan(d.createdAt, 'muted ev-time')}
    </div>
    <div>${esc(a.summary)}</div>
    ${git}
    ${checks ? `<div style="margin-top:6px">${checks}</div>` : ''}
    ${unresolved}
    ${d.evidence ? jsonDetails(d.evidence, 'evidence') : ''}
    ${a.kind === 'text' && a.content ? jsonDetails(a.content, 'content') : ''}
    ${renderLinks(a, linked)}
  </div>`
}

function renderVerification(v) {
  const verdict = v.verdict === 'pass'
    ? `<span class="pill pass">pass</span>`
    : `<span class="pill fail">fail</span>`
  const criteria = (v.criteria ?? []).length
    ? `<table>
        <thead><tr><th>Criterion</th><th>Status</th><th>Evidence</th></tr></thead>
        <tbody>${v.criteria.map((c) => `
          <tr>
            <td>${c.id ? `<span class="mono">${esc(c.id)}</span> ` : ''}${esc(c.criterion)}</td>
            <td><span class="pill ${c.status === 'pass' ? 'pass' : c.status === 'fail' ? 'fail' : 'skipped'}">${esc(c.status)}</span></td>
            <td>${esc(c.evidence ?? '')}</td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : ''
  return `
  <div class="rec">
    <div class="rec-head">
      ${verdict}
      <span class="muted" style="font-size:12px">by ${esc(v.createdBy)}</span>
      ${timeSpan(v.createdAt, 'muted ev-time')}
    </div>
    ${v.subject ? `<div class="muted" style="font-size:12px">checked delivery <span class="mono">${esc(shortId(v.subject.deliveryId))}</span> (attempt ${Number(v.subject.attempt)}, ${
      v.subject.commit ? `commit <span class="mono">${esc(v.subject.commit)}</span>` : v.subject.contentSha256 ? `content <span class="mono">${esc(v.subject.contentSha256.slice(0, 12))}</span>` : esc(v.subject.kind)
    })</div>` : ''}
    ${criteria}
    ${v.evidence ? `<div class="muted" style="font-size:13px;margin-top:4px">${esc(v.evidence)}</div>` : ''}
  </div>`
}

function renderClaims(claims) {
  return `
  <div class="table-wrap"><table>
    <thead><tr><th>Agent</th><th>Step</th><th>Attempt</th><th>Status</th><th>Lease</th></tr></thead>
    <tbody>${claims.map((c) => `
      <tr>
        <td class="mono">${esc(c.agentId)}</td>
        <td>${esc(c.step)}</td>
        <td>${Number(c.attempt)}</td>
        <td>${esc(c.status)}</td>
        <td title="claimed ${esc(c.claimedAt)}">${c.status === 'active' ? `expires ${esc(relTime(c.expiresAt))}` : esc(relTime(c.heartbeatAt ?? c.claimedAt))}</td>
      </tr>`).join('')}
    </tbody>
  </table></div>`
}

function renderTimeline(events) {
  const sorted = [...events].sort((a, b) => Number(a.seq) - Number(b.seq))
  return `<ul class="ev-list">${sorted.map((e) => `
    <li class="ev">
      <div class="ev-head">
        <span class="ev-type">${esc(e.type)}</span>
        <span class="ev-actor">${esc(e.actor)}</span>
        ${timeSpan(e.createdAt, 'ev-time')}
      </div>
      ${hasData(e.data) ? jsonDetails(e.data) : ''}
    </li>`).join('')}</ul>`
}

function relatedDecision(d) {
  const tag = d.status === 'pending'
    ? `<span class="tag g-attention">pending</span>`
    : d.status === 'approved'
      ? `<span class="pill pass">approved</span>`
      : `<span class="pill fail">denied</span>`
  return `
  <div class="rec">
    <div class="rec-head">${tag} <b>${esc(d.title)}</b> <span class="muted" style="font-size:12px">${esc(d.kind)} · ${esc(d.requestedBy)}</span> ${timeSpan(d.createdAt, 'muted ev-time')}</div>
    ${d.description ? `<div style="font-size:13px">${esc(d.description)}</div>` : ''}
    ${d.status !== 'pending' ? `<div class="muted" style="font-size:12px">by ${esc(d.decidedBy ?? '?')}${d.note ? ` — note: ${esc(d.note)}` : ''}</div>` : `<div style="font-size:12px"><a href="#decisions/${encodeURIComponent(d.id)}">resolve in the decision inbox</a></div>`}
  </div>`
}

function renderDetail(data, cost) {
  const { task: t, claims = [], deliveries = [], verifications = [], decisions = [], events = [], runs = [], linkedDeliveries = {} } = data
  const actions = []
  const pendingDecisions = decisions.filter((d) => d.status === 'pending')
  const needsAck = t.state === 'presented' && t.requiresAck
  if (!TERMINAL.has(t.state)) actions.push(`<button class="danger" data-task-action="cancel" data-id="${esc(t.id)}" data-fkey="cancel:${esc(t.id)}">Cancel task</button>`)

  const prereqs = (data.prerequisites ?? []).length
    ? `<ul class="crit-list">${data.prerequisites.map((p) => `
        <li><a href="${esc(taskHref(p.id))}">${esc(p.title)}</a> ${stateTag(p.state)}
          ${p.satisfied ? '<span class="pill pass">verified</span>' : '<span class="muted">not yet verified</span>'}</li>`).join('')}</ul>`
    : undefined
  const context = (t.context ?? []).length
    ? `<ul class="crit-list">${t.context.map((c) => `<li class="mono">${esc(c)}</li>`).join('')}</ul>`
    : undefined
  const criteria = (t.acceptanceCriteria ?? []).length
    ? `<ul class="crit-list">${t.acceptanceCriteria.map((c) => `<li><span class="mono">${esc(c.id)}</span> ${esc(c.text)}${c.source ? ` <span class="muted" style="font-size:12px">${esc(c.source)}</span>` : ''}</li>`).join('')}</ul>`
    : `<span class="muted">none recorded</span>`
  const pass = [...verifications].reverse().find((v) => v.verdict === 'pass' && v.deliveryId)

  // what the owner must do here, first and loud
  const needs = []
  if (needsAck) {
    needs.push(`
      <div class="needs-you needs-you-panel">
        <span class="ny-label">Awaiting your acknowledgment</span>
        <div>This result passed verification. It closes as Done when you acknowledge it.</div>
        <div class="ny-acts">
          ${pass ? `<a href="${esc(resultHref(pass.deliveryId))}">Review the verified result</a>` : ''}
          <button class="primary" data-task-action="ack" data-id="${esc(t.id)}" data-fkey="ack:${esc(t.id)}">Acknowledge</button>
        </div>
      </div>`)
  }
  for (const d of pendingDecisions) {
    needs.push(`
      <div class="needs-you needs-you-panel">
        <span class="ny-label">Waiting for your decision</span>
        <div><b>${esc(d.title)}</b></div>
        <div class="ny-acts"><a class="btn primary" href="#decisions/${encodeURIComponent(d.id)}" data-fkey="decide:${esc(d.id)}">Decide</a></div>
      </div>`)
  }

  $panel.innerHTML = `
  <div class="panel-head">
    <h2 id="panel-title" tabindex="-1">${esc(t.title)}</h2>
    ${stateTag(t.state, t.requiresAck)}
    <button class="panel-close" data-close-panel title="Close (Esc)" aria-label="Close task detail" data-fkey="close">✕</button>
  </div>
  <div class="card-meta">
    ${data.prd && data.prd.id !== t.id ? `<span>PRD <a href="#prd/${encodeURIComponent(data.prd.id)}">${esc(data.prd.title)}</a></span>` : ''}
    ${data.prd && data.prd.id === t.id ? `<a href="#prd/${encodeURIComponent(t.id)}">Open PRD progress</a>` : ''}
    ${data.parent && data.parent.id !== data.prd?.id ? `<span>in <a href="${esc(taskHref(data.parent.id))}">${esc(data.parent.title)}</a></span>` : ''}
    <span class="mono" title="task id">${esc(t.id)}</span>
    <span>rev ${Number(t.revision)}</span>
    <span>attempt ${Number(t.attempts)}/${Number(t.maxAttempts)}</span>
    <span>project ${esc(t.project)}</span>
    ${timeSpan(t.createdAt)}
  </div>
  ${needs.join('')}
  ${data.status && data.status.kind !== 'owner' ? `<div class="rec panel-status">${statusLine(data.status, { taskHref })}</div>` : ''}
  ${pass && !needsAck ? `<div class="panel-result"><a href="${esc(resultHref(pass.deliveryId))}" data-fkey="res:${esc(pass.deliveryId)}">Open the verified result</a></div>` : ''}
  ${cost ? `<div class="muted cost-line">Cost: ${esc(fmtCost(cost.costUsd))} self / ${esc(fmtCost(cost.subtree?.costUsd))} subtree (${Number(cost.subtree?.runs ?? 0)} runs)</div>` : ''}
  ${actions.length ? `<div class="panel-actions">${actions.join('')}</div>` : ''}
  ${t.blockedReason && !(t.state === 'blocked' && data.status?.kind === 'blocked')
    ? `<div class="rec" style="border-color:var(--attention)"><b>${t.state === 'blocked' ? 'Blocked' : 'Note'}:</b> ${esc(t.blockedReason)}</div>`
    : ''}
  ${data.handoff && !data.handoff.ready ? `<div class="rec" style="border-color:var(--attention)"><b>Handoff incomplete — not claimable:</b>
    <ul class="crit-list">${data.handoff.gaps.map((g) => `<li>${esc(g.message)}<div style="font-size:12px">Who can resolve it: ${esc(g.resolver)} · Next: <span class="mono">${esc(g.nextAction)}</span></div></li>`).join('')}</ul></div>` : ''}

  ${section('Spec', `
    ${kvRows([
      ['outcome', t.outcome ? esc(t.outcome) : undefined],
      ['owner', t.owner ? esc(t.owner) : undefined],
      ['role', t.role ? `<span class="chip">${esc(t.role)}</span>` : undefined],
      ['verify role', t.verifyRole ? esc(t.verifyRole) : undefined],
      ['deliverable', t.deliverable ? esc(t.deliverable) : undefined],
      ['priority', t.priority !== 0 ? esc(String(t.priority)) : undefined],
      ['requires ack', t.requiresAck ? 'yes' : undefined],
      ['parent', data.parent ? `<a href="${esc(taskHref(data.parent.id))}">${esc(data.parent.title)}</a>` : undefined],
      ['prerequisites', prereqs],
      ['superseded by', t.supersededBy ? `<button class="link mono" data-open-task="${esc(t.supersededBy)}">${esc(shortId(t.supersededBy))}</button>` : undefined],
    ])}
    <h3 class="sub-h">Acceptance criteria</h3>
    ${criteria}
    <h3 class="sub-h">Scope</h3>
    ${renderScope(t.scope)}
    ${context ? `<h3 class="sub-h">Context</h3>${context}` : ''}
  `)}

  ${deliveries.length ? section(`Deliveries (${deliveries.length})`, deliveries.map((d) => renderDelivery(d, linkedDeliveries)).join('')) : ''}
  ${verifications.length ? section(`Verifications (${verifications.length})`, verifications.map(renderVerification).join('')) : ''}
  ${decisions.length ? section(`Decisions (${decisions.length})`, decisions.map(relatedDecision).join('')) : ''}
  ${claims.length ? section(`Claims (${claims.length})`, renderClaims(claims)) : ''}
  ${Array.isArray(runs) && runs.length ? section(`Runs (${runs.length})`, runsTable(runs, { withTask: false })) : ''}
  ${section('Timeline', events.length ? renderTimeline(events) : `<span class="muted">No events recorded.</span>`)}
  `
}

function renderResult(r) {
  const d = r.delivery
  const pass = (r.verifications ?? []).find((v) => v.verdict === 'pass')
  const verdict = pass
    ? `<span class="pill pass">verified</span>`
    : (r.verifications ?? []).length
      ? `<span class="pill fail">did not pass</span>`
      : `<span class="pill skipped">not verified</span>`
  $panel.innerHTML = `
  <div class="panel-head">
    <h2 id="panel-title" tabindex="-1">${esc(r.task?.title ?? 'Delivered version')}</h2>
    ${verdict}
    <button class="panel-close" data-close-panel title="Close (Esc)" aria-label="Close result" data-fkey="close">✕</button>
  </div>
  <div class="card-meta">
    ${r.task ? `<a href="${esc(taskHref(r.task.id))}">Open the task</a>` : ''}
    <span class="mono">${esc(d.id)}</span>
    <span>attempt ${Number(d.attempt)} · rev ${Number(d.revision)}</span>
    <a href="/api/deliveries/${encodeURIComponent(d.id)}" target="_blank" rel="noopener">raw record</a>
  </div>
  ${section('This exact version', renderDelivery(d, {}))}
  ${(r.verifications ?? []).length ? section('Verification of this version', r.verifications.map(renderVerification).join('')) : ''}`
}

// ---------------------------------------------------------------------------
// Panel lifecycle (task detail or a verified version)
// ---------------------------------------------------------------------------

let panelOpener = null // the element focus returns to when the panel closes
let panelOpenerKey = null

function showPanel() {
  if ($panel.classList.contains('hidden')) {
    const a = document.activeElement
    panelOpener = a && a !== document.body && !$panel.contains(a) ? a : null
    panelOpenerKey = panelOpener?.getAttribute?.('data-fkey') ?? null
  }
  $panel.classList.remove('hidden')
  $backdrop.classList.remove('hidden')
}

function focusPanel() {
  if (!$panel.contains(document.activeElement)) $panel.querySelector('#panel-title')?.focus({ preventScroll: true })
}

async function loadTask(id, { quiet = false } = {}) {
  state.openTaskId = id
  state.openResultId = null
  const epoch = ++detailEpoch
  if (!quiet) {
    showPanel()
    $panel.innerHTML = `<div class="panel-head"><h2 id="panel-title" tabindex="-1">Loading…</h2><button class="panel-close" data-close-panel aria-label="Close">✕</button></div>`
    focusPanel()
  }
  let data
  let cost = null
  try {
    ;[data, cost] = await Promise.all([
      api(`/api/tasks/${encodeURIComponent(id)}`, { silent: true }),
      api(`/api/tasks/${encodeURIComponent(id)}/cost`, { silent: true }).catch(() => null),
    ])
  } catch (err) {
    if (epoch !== detailEpoch || state.openTaskId !== id) return
    if (err?.status === 404) {
      // The open task vanished (e.g. telemetry purge). Close once, say so
      // once; the 5s polling fallback must not re-toast forever.
      closePanel()
      toast('Task no longer exists — it may have been purged')
    } else if (!quiet) {
      closePanel()
      toast(`Could not load task ${shortId(id)}`)
    }
    return
  }
  if (epoch !== detailEpoch || state.openTaskId !== id) return
  preserveUi($panel, () => renderDetail(data, cost))
  if (!quiet) focusPanel()
}

async function loadResult(id, { quiet = false } = {}) {
  state.openResultId = id
  state.openTaskId = null
  const epoch = ++detailEpoch
  if (!quiet) {
    showPanel()
    $panel.innerHTML = `<div class="panel-head"><h2 id="panel-title" tabindex="-1">Loading…</h2><button class="panel-close" data-close-panel aria-label="Close">✕</button></div>`
    focusPanel()
  }
  let r
  try {
    r = await api(`/api/deliveries/${encodeURIComponent(id)}`, { silent: true })
  } catch (err) {
    if (epoch !== detailEpoch || state.openResultId !== id) return
    if (quiet && err?.status !== 404) return // keep what is shown; the next event retries
    $panel.innerHTML = `
      <div class="panel-head"><h2 id="panel-title" tabindex="-1">Result unavailable</h2><button class="panel-close" data-close-panel aria-label="Close">✕</button></div>
      <div class="rec">${err?.status === 404 ? 'This verified version is no longer stored — it may have been purged.' : 'Could not load this result. Retrying on the next event…'}</div>`
    return
  }
  if (epoch !== detailEpoch || state.openResultId !== id) return
  preserveUi($panel, () => renderResult(r))
  if (!quiet) focusPanel()
}

function refreshOpenPanel() {
  if (state.openTaskId) return loadTask(state.openTaskId, { quiet: true })
  if (state.openResultId) return loadResult(state.openResultId, { quiet: true })
  return Promise.resolve()
}

function hidePanel() {
  state.openTaskId = null
  state.openResultId = null
  detailEpoch++
  const wasOpen = !$panel.classList.contains('hidden')
  $panel.classList.add('hidden')
  $backdrop.classList.add('hidden')
  $panel.innerHTML = ''
  if (wasOpen) {
    // back to what opened it; if that is gone (an acknowledged item leaves Needs you), to the view
    const back = (panelOpener && document.contains(panelOpener) ? panelOpener : null) ?? (panelOpenerKey ? findByKey(document, panelOpenerKey) : null) ?? $view
    back.focus({ preventScroll: true })
  }
  panelOpener = null
  panelOpenerKey = null
}

/** Close the panel and drop it from the address (so a reload does not reopen it). */
function closePanel() {
  if (state.route.task || state.route.result) {
    history.replaceState(null, '', `#${baseHash()}`)
    state.route = { ...state.route, task: null, result: null }
  }
  hidePanel()
}

async function cancelTask(id) {
  const reason = await askText({ title: 'Cancel this task?', label: 'Reason (recorded on the task)', okLabel: 'Cancel task' })
  if (reason === null) return
  const by = await identity()
  if (!by) return
  await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { body: { reason, by } })
  toast('Task canceled', 'ok')
  scheduleRefresh({ detail: true })
}

async function ackTask(id, btn) {
  const by = await identity()
  if (!by) return
  if (btn) btn.disabled = true
  try {
    await api(`/api/tasks/${encodeURIComponent(id)}/ack`, { body: { by } })
  } catch {
    if (btn) btn.disabled = false
    return
  }
  toast('Acknowledged — the task is done', 'ok')
  await Promise.allSettled([refreshSummary(), refreshOpenPanel(), renderCurrentView()])
}

// ---------------------------------------------------------------------------
// View routing
// ---------------------------------------------------------------------------

const RENDERERS = {
  board: renderBoard,
  prd: renderPrd,
  decisions: renderDecisionsView,
  workers: renderWorkers,
  roles: renderRoles,
  metrics: renderMetrics,
  storage: (epoch) => renderStorage($view, () => epoch === viewEpoch && state.view === 'storage'),
}

async function renderCurrentView() {
  const epoch = ++viewEpoch
  for (const a of document.querySelectorAll('#tabs a')) {
    const on = a.dataset.tab === state.view
    a.classList.toggle('active', on)
    if (on) a.setAttribute('aria-current', 'page')
    else a.removeAttribute('aria-current')
  }
  try {
    await RENDERERS[state.view](epoch)
  } catch {
    if (epoch === viewEpoch && !$view.innerHTML) {
      $view.innerHTML = `<div class="empty">Could not load this view. Retrying on the next event…</div>`
    }
  }
}

/** Apply the address: the view, then the panel on top of it. */
async function route() {
  const r = parseRoute()
  if (r.view === 'task') {
    // a bare task link: land on that task inside its PRD
    const id = r.arg
    let target = `#board?task=${encodeURIComponent(id ?? '')}`
    try {
      const data = await api(`/api/tasks/${encodeURIComponent(id)}`, { silent: true })
      if (data.prd) target = `#prd/${encodeURIComponent(data.prd.id)}?task=${encodeURIComponent(id)}`
    } catch {
      /* the board will say it no longer exists */
    }
    history.replaceState(null, '', target)
    return route()
  }
  // a remembered toggle with a bare address: put it in the address
  const toggle = VIEW_TOGGLES[r.view]
  if (toggle && !r.arg && storedFlag(toggle.key)) {
    r.arg = toggle.arg
    const q = r.task ? `?task=${encodeURIComponent(r.task)}` : r.result ? `?result=${encodeURIComponent(r.result)}` : ''
    history.replaceState(null, '', `#${baseHash(r)}${q}`)
  }
  const prev = state.route
  state.route = r
  const baseChanged = prev.view !== r.view || prev.arg !== r.arg || !$view.innerHTML
  // a deep-linked decision takes focus on arrival only, never when a panel opens over it
  if (baseChanged && r.view === 'decisions' && r.arg) focusDecision(r.arg)
  if (baseChanged) {
    if (prev.view !== r.view) $view.innerHTML = ''
    state.view = r.view
    renderCurrentView()
  }
  if (r.task) {
    if (state.openTaskId !== r.task) loadTask(r.task)
  } else if (r.result) {
    if (state.openResultId !== r.result) loadResult(r.result)
  } else if (state.openTaskId || state.openResultId) {
    hidePanel()
  }
}

// ---------------------------------------------------------------------------
// Refresh scheduling (debounced; event bursts collapse into one refresh)
// ---------------------------------------------------------------------------

let refreshTimer = null
let refreshDetailWanted = false

function scheduleRefresh({ detail = false } = {}) {
  if (detail) refreshDetailWanted = true
  if (refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    const doDetail = refreshDetailWanted
    refreshDetailWanted = false
    Promise.allSettled([
      refreshSummary(),
      renderCurrentView(),
      doDetail ? refreshOpenPanel() : Promise.resolve(),
    ])
  }, 250)
}

// ---------------------------------------------------------------------------
// SSE stream + polling fallback
// ---------------------------------------------------------------------------

let pollTimer = null

function setConnected(ok) {
  const changed = state.connected !== ok
  state.connected = ok
  net.quiet = !ok
  $connDot.classList.toggle('live', ok)
  $connLabel.textContent = ok ? 'live' : 'reconnecting'
  $conn.title = ok ? 'Event stream connected' : 'Event stream down — polling every 5s'
  if (!ok && pollTimer === null) {
    pollTimer = setInterval(() => scheduleRefresh({ detail: true }), 5000)
  } else if (ok && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (changed && state.view === 'prd') scheduleRefresh()
}

function connectStream() {
  const es = new EventSource('/api/stream')
  es.onopen = () => {
    setConnected(true)
    scheduleRefresh({ detail: true }) // catch up on anything missed while down
  }
  // EventSource reconnects on its own; we only reflect its state.
  es.onerror = () => setConnected(es.readyState === EventSource.OPEN)
  es.addEventListener('maop', (e) => {
    let ev = null
    try {
      ev = JSON.parse(e.data)
    } catch {
      return
    }
    // the open panel refreshes for its own task, and for any change on a
    // verified-version view (its task may have moved on)
    const detail = Boolean(ev && ev.taskId && (ev.taskId === state.openTaskId || state.openResultId))
    scheduleRefresh({ detail })
  })
}

// ---------------------------------------------------------------------------
// Event delegation
// ---------------------------------------------------------------------------

document.addEventListener('click', (e) => {
  const openEl = e.target.closest('[data-open-task]')
  if (openEl) {
    openTask(openEl.dataset.openTask)
    return
  }
  if (e.target.closest('[data-close-panel]') || e.target === $backdrop) {
    closePanel()
    return
  }
  const viewToggle = e.target.closest('[data-view-toggle]')
  if (viewToggle) {
    const view = viewToggle.dataset.viewToggle
    const t = VIEW_TOGGLES[view]
    const on = state.route.arg !== t.arg
    setStoredFlag(t.key, on)
    location.hash = `#${view}${on ? `/${t.arg}` : ''}`
    return
  }
  const taskAction = e.target.closest('[data-task-action]')
  if (taskAction) {
    const { taskAction: action, id } = taskAction.dataset
    if (action === 'cancel') cancelTask(id).catch(() => {})
    if (action === 'ack') ackTask(id, taskAction).catch(() => {})
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return
  if (document.querySelector('dialog[open]')) return // the dialog handles its own Escape
  if (state.openTaskId || state.openResultId) closePanel()
})

window.addEventListener('hashchange', () => route())

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

initDecisions({
  taskHref,
  onResolved: () => {
    refreshSummary().catch(() => {})
    scheduleRefresh({ detail: true })
  },
})
initPrd({
  taskHref,
  resultHref,
  connected: () => state.connected !== false,
  // the PRD view moved the address from a task id to its PRD's id
  canonical: (id) => {
    if (state.route.view === 'prd') state.route = { ...state.route, arg: id }
  },
})
refreshSummary().catch(() => {})
route()
connectStream()
