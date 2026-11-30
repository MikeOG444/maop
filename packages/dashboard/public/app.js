// MAOP control dashboard. Static ES module, no build step, no frameworks.
// Philosophy: humans passively observe; the decision inbox is the only place
// human action is required, so it is the only loud thing on the page.

import { api, toast } from './api.js'
import { esc, hasData, jsonDetails, relTime, shortId, timeSpan } from './util.js'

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
  { name: 'Attention', states: ['blocked', 'awaiting_approval', 'failed'], cls: 'attention-col' },
]
const BOARD_STATES = COLUMNS.flatMap((c) => c.states)

const SUMMARY_GROUPS = [
  { key: 'queued', label: 'queued', states: ['intake', 'tasked', 'planning', 'ready'], hot: false },
  { key: 'active', label: 'active', states: ['executing', 'delivered', 'verifying'], hot: false },
  { key: 'attention', label: 'attention', states: ['blocked', 'awaiting_approval'], hot: true },
  { key: 'done', label: 'done', states: ['done'], hot: false },
  { key: 'failed', label: 'failed', states: ['failed'], hot: false },
]

const STATE_GROUP_CLS = {
  intake: 'g-queued', tasked: 'g-queued', planning: 'g-queued', ready: 'g-queued',
  executing: 'g-active',
  delivered: 'g-review', verifying: 'g-review',
  verified: 'g-verified', presented: 'g-verified',
  done: 'g-done',
  blocked: 'g-attention', awaiting_approval: 'g-attention',
  failed: 'g-failed', canceled: 'g-failed', superseded: 'g-failed',
}

const TERMINAL = new Set(['done', 'failed', 'canceled', 'superseded'])
const VIEWS = ['board', 'map', 'decisions', 'workers', 'roles', 'metrics']

function stateTag(state) {
  const cls = STATE_GROUP_CLS[state] ?? ''
  return `<span class="tag ${cls}">${esc(String(state).replace('_', ' '))}</span>`
}

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

const state = {
  view: 'board',
  openTaskId: null,
  connected: false,
}

const $view = document.getElementById('view')
const $panel = document.getElementById('panel')
const $backdrop = document.getElementById('backdrop')
const $chips = document.getElementById('chips')
const $decBadge = document.getElementById('decBadge')
const $connDot = document.getElementById('connDot')
const $connLabel = document.getElementById('connLabel')
const $conn = document.getElementById('conn')

// Render epochs guard against a slow response overwriting a newer render.
let viewEpoch = 0
let detailEpoch = 0

// ---------------------------------------------------------------------------
// Identity (persisted; used as "human:<name>" on every action)
// ---------------------------------------------------------------------------

function identity() {
  let name = null
  try {
    name = localStorage.getItem('maop.name')
  } catch {
    /* storage unavailable — prompt every time */
  }
  if (!name) {
    name = (window.prompt('Your name (recorded on the shared record as the acting human):') ?? '').trim()
    if (!name) return null
    try {
      localStorage.setItem('maop.name', name)
    } catch {
      /* fine — session-only identity */
    }
  }
  return `human:${name}`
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
  $decBadge.textContent = String(pending)
  $decBadge.classList.toggle('hidden', pending === 0)
  document.title = pending > 0 ? `(${pending}) MAOP` : 'MAOP'
}

// ---------------------------------------------------------------------------
// Board view
// ---------------------------------------------------------------------------

function taskCard(t) {
  return `
  <article class="card" data-open-task="${esc(t.id)}">
    <div class="card-title">${esc(t.title)}</div>
    <div class="card-meta">
      ${stateTag(t.state)}
      <span class="mono" title="${esc(t.id)}">${esc(shortId(t.id))}</span>
      ${t.role ? `<span class="chip">${esc(t.role)}</span>` : ''}
      ${t.owner ? `<span title="owner">${esc(t.owner)}</span>` : ''}
      <span title="attempt">${Number(t.attempts)}/${Number(t.maxAttempts)}</span>
      ${timeSpan(t.createdAt)}
    </div>
  </article>`
}

async function renderBoard(epoch) {
  const tasks = await api(`/api/tasks?state=${BOARD_STATES.join(',')}`)
  if (epoch !== viewEpoch || state.view !== 'board') return
  if (!Array.isArray(tasks) || tasks.length === 0) {
    $view.innerHTML = `<div class="empty">No tasks yet. Create one with <code>npm run maop -- task create</code> or POST /api/tasks.</div>`
    return
  }
  const byState = new Map()
  for (const t of tasks) {
    if (!byState.has(t.state)) byState.set(t.state, [])
    byState.get(t.state).push(t)
  }
  $view.innerHTML = `<div class="board">${COLUMNS.map((col) => {
    const items = col.states.flatMap((st) => byState.get(st) ?? [])
    return `
    <section class="col ${col.cls}">
      <h2>${esc(col.name)} <span class="col-count">${items.length}</span></h2>
      ${items.map(taskCard).join('') || `<div class="muted" style="font-size:12px;padding:2px">—</div>`}
    </section>`
  }).join('')}</div>`
}

// ---------------------------------------------------------------------------
// Decision inbox
// ---------------------------------------------------------------------------

function decisionCard(d) {
  return `
  <article class="dec-card" data-decision="${esc(d.id)}">
    <div class="dec-head">
      <span class="dec-title">${esc(d.title)}</span>
      <span class="tag g-attention">${esc(d.kind)}</span>
    </div>
    ${d.description ? `<div class="dec-desc">${esc(d.description)}</div>` : ''}
    <div class="dec-meta">
      <span>requested by ${esc(d.requestedBy)}</span>
      ${d.taskId ? `<span>task <button class="link mono" data-open-task="${esc(d.taskId)}">${esc(shortId(d.taskId))}</button></span>` : ''}
      ${timeSpan(d.createdAt)}
    </div>
    ${hasData(d.payload) ? jsonDetails(d.payload, 'payload') : ''}
    <div class="dec-actions">
      <input type="text" data-note placeholder="Optional note">
      <button class="approve" data-resolve="approved" data-id="${esc(d.id)}">Approve</button>
      <button class="danger" data-resolve="denied" data-id="${esc(d.id)}">Deny</button>
    </div>
  </article>`
}

function resolvedRow(d) {
  const verdict = d.status === 'approved'
    ? `<span class="pill pass">approved</span>`
    : `<span class="pill fail">denied</span>`
  return `
  <div class="dec-resolved">
    <div class="rec-head">
      ${verdict}
      <b>${esc(d.title)}</b>
      <span class="muted" style="font-size:12px">by ${esc(d.decidedBy ?? '?')}</span>
      ${timeSpan(d.decidedAt ?? d.createdAt, 'muted ev-time')}
    </div>
    ${d.note ? `<div class="muted" style="font-size:13px">note: ${esc(d.note)}</div>` : ''}
    ${d.taskId ? `<div style="font-size:12px">task <button class="link mono" data-open-task="${esc(d.taskId)}">${esc(shortId(d.taskId))}</button></div>` : ''}
  </div>`
}

async function renderDecisions(epoch) {
  // The contract specifies ?status= as a filter; fetch each status explicitly
  // rather than assuming what an unfiltered request returns.
  const [pending, approved, denied] = await Promise.all([
    api('/api/decisions?status=pending'),
    api('/api/decisions?status=approved'),
    api('/api/decisions?status=denied'),
  ])
  if (epoch !== viewEpoch || state.view !== 'decisions') return

  const resolved = [...approved, ...denied].sort(
    (a, b) => String(b.decidedAt ?? b.createdAt).localeCompare(String(a.decidedAt ?? a.createdAt)),
  )
  const pendingHtml = pending.length
    ? `<div class="dec-list">${pending.map(decisionCard).join('')}</div>`
    : `<div class="empty">No pending decisions — the system is running itself.</div>`
  const resolvedHtml = resolved.length
    ? `<details class="resolved-sec"><summary>Resolved decisions (${resolved.length})</summary>${resolved.map(resolvedRow).join('')}</details>`
    : ''
  $view.innerHTML = pendingHtml + resolvedHtml
}

async function resolveDecision(id, status, note) {
  const by = identity()
  if (!by) return
  await api(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
    body: { status, by, note: note || undefined },
  })
  toast(`Decision ${status}`, 'ok')
  scheduleRefresh({ detail: true })
}

// ---------------------------------------------------------------------------
// Workers view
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
  if (!workers.length) {
    const empty = pool?.enabled
      ? `<div class="empty">No workers yet — the pool starts them as work becomes claimable.</div>`
      : `<div class="empty">No workers registered. Start one with <code>npm run maop -- worker --roles planner,implementer,verifier</code>.</div>`
    $view.innerHTML = poolPanel(pool) + empty
    return
  }
  $view.innerHTML = `
  ${poolPanel(pool)}
  <div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>Name</th><th>ID</th><th>Roles</th><th>Runner</th><th>Last heartbeat</th><th>Started</th></tr></thead>
    <tbody>${workers.map((w) => `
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
    Array.isArray(v) ? v.map((x) => `<span class="mono">${esc(x)}</span>`).join(', ') : esc(String(v)),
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
    ${d.status !== 'pending' ? `<div class="muted" style="font-size:12px">by ${esc(d.decidedBy ?? '?')}${d.note ? ` — ${esc(d.note)}` : ''}</div>` : `<div style="font-size:12px"><a href="#decisions">resolve in the decision inbox</a></div>`}
  </div>`
}

function renderDetail(data, cost) {
  const { task: t, claims = [], deliveries = [], verifications = [], decisions = [], events = [], runs = [], linkedDeliveries = {} } = data
  const actions = []
  if (!TERMINAL.has(t.state)) actions.push(`<button class="danger" data-task-action="cancel" data-id="${esc(t.id)}">Cancel</button>`)
  if (t.state === 'presented') actions.push(`<button class="primary" data-task-action="ack" data-id="${esc(t.id)}">Acknowledge</button>`)

  const deps = (t.deps ?? []).length
    ? t.deps.map((id) => `<button class="link mono" data-open-task="${esc(id)}">${esc(shortId(id))}</button>`).join(', ')
    : undefined
  const context = (t.context ?? []).length
    ? `<ul class="crit-list">${t.context.map((c) => `<li class="mono">${esc(c)}</li>`).join('')}</ul>`
    : undefined
  const criteria = (t.acceptanceCriteria ?? []).length
    ? `<ul class="crit-list">${t.acceptanceCriteria.map((c) => `<li><span class="mono">${esc(c.id)}</span> ${esc(c.text)}${c.source ? ` <span class="muted" style="font-size:12px">${esc(c.source)}</span>` : ''}</li>`).join('')}</ul>`
    : `<span class="muted">none recorded</span>`

  $panel.innerHTML = `
  <div class="panel-head">
    <h2>${esc(t.title)}</h2>
    ${stateTag(t.state)}
    <button class="panel-close" data-close-panel title="Close (Esc)">✕</button>
  </div>
  <div class="card-meta">
    <span class="mono" title="task id">${esc(t.id)}</span>
    <span>rev ${Number(t.revision)}</span>
    <span>attempt ${Number(t.attempts)}/${Number(t.maxAttempts)}</span>
    <span>project ${esc(t.project)}</span>
    ${timeSpan(t.createdAt)}
  </div>
  ${cost ? `<div class="muted cost-line">Cost: ${esc(fmtCost(cost.costUsd))} self / ${esc(fmtCost(cost.subtree?.costUsd))} subtree (${Number(cost.subtree?.runs ?? 0)} runs)</div>` : ''}
  ${actions.length ? `<div class="panel-actions">${actions.join('')}</div>` : ''}
  ${t.blockedReason ? `<div class="rec" style="border-color:var(--attention)"><b>Blocked:</b> ${esc(t.blockedReason)}</div>` : ''}
  ${data.handoff && !data.handoff.ready ? `<div class="rec" style="border-color:var(--attention)"><b>Handoff incomplete — not claimable:</b>
    <ul class="crit-list">${data.handoff.gaps.map((g) => `<li>${esc(g.message)}<div style="font-size:12px">Who can resolve it: ${esc(g.resolver)} · Next: <span class="mono">${esc(g.nextAction)}</span></div></li>`).join('')}</ul></div>` : ''}
  ${data.waitingOn ? `<div class="rec" style="border-color:var(--attention)"><b>Waiting:</b> ${esc(data.waitingOn.message)}: ${data.waitingOn.workers.map((id) => `<span class="mono">${esc(id)}</span>`).join(', ')}</div>` : ''}

  ${section('Spec', `
    ${kvRows([
      ['outcome', t.outcome ? esc(t.outcome) : undefined],
      ['owner', t.owner ? esc(t.owner) : undefined],
      ['role', t.role ? `<span class="chip">${esc(t.role)}</span>` : undefined],
      ['verify role', t.verifyRole ? esc(t.verifyRole) : undefined],
      ['deliverable', t.deliverable ? esc(t.deliverable) : undefined],
      ['priority', t.priority !== 0 ? esc(String(t.priority)) : undefined],
      ['requires ack', t.requiresAck ? 'yes' : undefined],
      ['parent', t.parentId ? `<button class="link mono" data-open-task="${esc(t.parentId)}">${esc(shortId(t.parentId))}</button>` : undefined],
      ['deps', deps],
      ['superseded by', t.supersededBy ? `<button class="link mono" data-open-task="${esc(t.supersededBy)}">${esc(shortId(t.supersededBy))}</button>` : undefined],
    ])}
    <h3 style="margin:10px 0 2px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;border:none">Acceptance criteria</h3>
    ${criteria}
    <h3 style="margin:10px 0 2px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;border:none">Scope</h3>
    ${renderScope(t.scope)}
    ${context ? `<h3 style="margin:10px 0 2px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;border:none">Context</h3>${context}` : ''}
  `)}

  ${deliveries.length ? section(`Deliveries (${deliveries.length})`, deliveries.map((d) => renderDelivery(d, linkedDeliveries)).join('')) : ''}
  ${verifications.length ? section(`Verifications (${verifications.length})`, verifications.map(renderVerification).join('')) : ''}
  ${decisions.length ? section(`Decisions (${decisions.length})`, decisions.map(relatedDecision).join('')) : ''}
  ${claims.length ? section(`Claims (${claims.length})`, renderClaims(claims)) : ''}
  ${Array.isArray(runs) && runs.length ? section(`Runs (${runs.length})`, runsTable(runs, { withTask: false })) : ''}
  ${section('Timeline', events.length ? renderTimeline(events) : `<span class="muted">No events recorded.</span>`)}
  `
}

async function openTask(id) {
  state.openTaskId = id
  const epoch = ++detailEpoch
  $panel.classList.remove('hidden')
  $backdrop.classList.remove('hidden')
  $panel.innerHTML = `<div class="panel-head"><h2>Loading…</h2><button class="panel-close" data-close-panel>✕</button></div>`
  let data
  let cost = null
  try {
    ;[data, cost] = await Promise.all([
      api(`/api/tasks/${encodeURIComponent(id)}`, { silent: true }),
      api(`/api/tasks/${encodeURIComponent(id)}/cost`, { silent: true }).catch(() => null),
    ])
  } catch (err) {
    if (epoch !== detailEpoch || state.openTaskId !== id) return
    closePanel()
    toast(err?.status === 404
      ? 'Task no longer exists — it may have been purged'
      : `Could not load task ${shortId(id)}`)
    return
  }
  if (epoch !== detailEpoch || state.openTaskId !== id) return
  renderDetail(data, cost)
}

async function refreshOpenTask() {
  if (!state.openTaskId) return
  const id = state.openTaskId
  const epoch = ++detailEpoch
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
    }
    return
  }
  if (epoch !== detailEpoch || state.openTaskId !== id) return
  renderDetail(data, cost)
}

function closePanel() {
  state.openTaskId = null
  detailEpoch++
  $panel.classList.add('hidden')
  $backdrop.classList.add('hidden')
}

async function cancelTask(id) {
  const reason = window.prompt('Reason for canceling this task:')
  if (reason === null) return
  const by = identity()
  if (!by) return
  await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { body: { reason, by } })
  toast('Task canceled', 'ok')
  scheduleRefresh({ detail: true })
}

async function ackTask(id) {
  const by = identity()
  if (!by) return
  await api(`/api/tasks/${encodeURIComponent(id)}/ack`, { body: { by } })
  toast('Acknowledged', 'ok')
  scheduleRefresh({ detail: true })
}

// ---------------------------------------------------------------------------
// View routing
// ---------------------------------------------------------------------------

const RENDERERS = {
  board: renderBoard,
  map: renderMap,
  decisions: renderDecisions,
  workers: renderWorkers,
  roles: renderRoles,
  metrics: renderMetrics,
}

// ---------------------------------------------------------------------------
// Map view: the work tree of a released PRD (GET /api/trees, /api/tasks/:id/tree)
// ---------------------------------------------------------------------------

let mapRoot = null

function treeNode(n) {
  const t = n.task
  const kind = t.kind === 'root' ? 'PRD' : t.kind
  const plan = n.plan
    ? `<span class="chip" title="${esc(n.plan.rationale)}">${esc(n.plan.size)} plan${n.plan.status !== 'applied' ? ` · ${esc(n.plan.status)}` : ''}</span>`
    : ''
  const closing = t.closing ? `<span class="chip">${esc(t.closing)}</span>` : ''
  const waits = n.waitingOn.length
    ? `<div style="font-size:12px" class="muted">waits for ${n.waitingOn.map((w) => `<button class="link" data-open-task="${esc(w.id)}">${esc(w.title)}</button> (${esc(w.state)})`).join(', ')}</div>`
    : ''
  const decisions = n.pendingDecisions.length
    ? `<div style="font-size:12px"><a href="#decisions"><b>decision needed:</b> ${n.pendingDecisions.map((d) => esc(d.title)).join('; ')}</a></div>`
    : ''
  const blocker = t.blockedReason ? `<div style="font-size:12px;color:var(--attention)">${esc(t.blockedReason)}</div>` : ''
  const gaps = n.handoffGaps.length ? `<div style="font-size:12px;color:var(--attention)">handoff incomplete: ${esc(n.handoffGaps.join('; '))}</div>` : ''
  const verified = n.verified
    ? `<a class="pill pass" href="${esc(n.verified.href)}" target="_blank" rel="noopener" title="verification ${esc(n.verified.verificationId)}">verified result</a>`
    : ''
  return `
  <li style="margin:6px 0">
    <span class="chip">${esc(kind)}</span>
    <button class="link" data-open-task="${esc(t.id)}"><b>${esc(t.title)}</b></button>
    ${stateTag(t.state)} ${t.role ? `<span class="chip">${esc(t.role)}</span>` : ''} ${closing} ${plan} ${verified}
    ${waits}${decisions}${blocker}${gaps}
    ${n.children.length ? `<ul style="list-style:none;padding-left:22px;border-left:1px solid var(--border, #ccc);margin-left:6px">${n.children.map(treeNode).join('')}</ul>` : ''}
  </li>`
}

async function renderMap(epoch) {
  const trees = await api('/api/trees')
  if (epoch !== viewEpoch || state.view !== 'map') return
  if (!trees.length) {
    $view.innerHTML = `<div class="empty">No planned work yet. Release a PRD with <code>maop intake &lt;file&gt; --dispatch</code>; its work tree appears here as it is planned.</div>`
    return
  }
  if (!mapRoot || !trees.some((t) => t.id === mapRoot)) mapRoot = trees[trees.length - 1].id
  const tree = await api(`/api/tasks/${encodeURIComponent(mapRoot)}/tree`)
  if (epoch !== viewEpoch || state.view !== 'map') return
  const picker = trees.map((t) => `
    <button class="${t.id === mapRoot ? 'primary' : ''}" data-map-root="${esc(t.id)}">${esc(t.title)}
      <span class="muted" style="font-size:12px">${Number(t.descendants)} · ${esc(t.state)}</span></button>`).join(' ')
  $view.innerHTML = `
  <div style="margin-bottom:10px">${picker}</div>
  <ul style="list-style:none;padding-left:0">${treeNode(tree)}</ul>`
}

document.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-map-root]')
  if (!el) return
  mapRoot = el.dataset.mapRoot
  renderCurrentView()
})

function currentView() {
  const h = location.hash.replace(/^#/, '')
  return VIEWS.includes(h) ? h : 'board'
}

async function renderCurrentView() {
  const epoch = ++viewEpoch
  for (const a of document.querySelectorAll('#tabs a')) {
    a.classList.toggle('active', a.dataset.tab === state.view)
  }
  try {
    await RENDERERS[state.view](epoch)
  } catch {
    if (epoch === viewEpoch && !$view.innerHTML) {
      $view.innerHTML = `<div class="empty">Could not load this view. Retrying on the next event…</div>`
    }
  }
}

function setView(v) {
  state.view = v
  renderCurrentView()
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
    const doDetail = refreshDetailWanted && state.openTaskId
    refreshDetailWanted = false
    Promise.allSettled([
      refreshSummary(),
      renderCurrentView(),
      doDetail ? refreshOpenTask() : Promise.resolve(),
    ])
  }, 250)
}

// ---------------------------------------------------------------------------
// SSE stream + polling fallback
// ---------------------------------------------------------------------------

let pollTimer = null

function setConnected(ok) {
  state.connected = ok
  $connDot.classList.toggle('live', ok)
  $connLabel.textContent = ok ? 'live' : 'reconnecting'
  $conn.title = ok ? 'Event stream connected' : 'Event stream down — polling every 5s'
  if (!ok && pollTimer === null) {
    pollTimer = setInterval(() => scheduleRefresh({ detail: true }), 5000)
  } else if (ok && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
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
    scheduleRefresh({ detail: Boolean(ev && ev.taskId && ev.taskId === state.openTaskId) })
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
  const taskAction = e.target.closest('[data-task-action]')
  if (taskAction) {
    const { taskAction: action, id } = taskAction.dataset
    if (action === 'cancel') cancelTask(id).catch(() => {})
    if (action === 'ack') ackTask(id).catch(() => {})
    return
  }
  const resolveBtn = e.target.closest('[data-resolve]')
  if (resolveBtn) {
    const card = resolveBtn.closest('.dec-card')
    const note = card?.querySelector('[data-note]')?.value?.trim() ?? ''
    resolveDecision(resolveBtn.dataset.id, resolveBtn.dataset.resolve, note).catch(() => {})
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.openTaskId) closePanel()
})

window.addEventListener('hashchange', () => setView(currentView()))

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

state.view = currentView()
refreshSummary().catch(() => {})
renderCurrentView()
connectStream()
