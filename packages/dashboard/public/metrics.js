// Metrics view: one time range, drilled All projects → Project → PRD.
// Fed by GET /api/metrics/scoped (core metrics.ts); `maop metrics --json`
// returns the same numbers for the same range. The address carries the whole
// view so it is shareable and survives a reload:
//   #metrics?project=<id>&prd=<id>&range=24h|7d|30d|all|custom[&from=YYYY-MM-DD&to=YYYY-MM-DD]
// Role stats and recent runs (GET /api/metrics) stay available below.

import { api } from './api.js'
import { esc, shortId } from './util.js'
import { preserveUi, stateTag } from './ui.js'

const PRESETS = [
  ['24h', '24h', 86_400_000],
  ['7d', '7 days', 7 * 86_400_000],
  ['30d', '30 days', 30 * 86_400_000],
  ['all', 'All time', null],
]
const DEFAULT_RANGE = '7d'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

let hooks = { taskHref: (id) => `#metrics?task=${encodeURIComponent(id)}` }

export function initMetrics(opts = {}) {
  hooks = { ...hooks, ...opts }
  document.addEventListener('submit', (e) => {
    const form = e.target.closest?.('form[data-metrics-custom]')
    if (!form) return
    e.preventDefault()
    const from = form.elements.from.value
    const to = form.elements.to.value
    const q = new URLSearchParams(form.dataset.base ?? '')
    q.set('range', 'custom')
    q.delete('from')
    q.delete('to')
    if (from) q.set('from', from)
    if (to) q.set('to', to)
    location.hash = `#metrics?${q}`
  })
}

// ---------------------------------------------------------------------------
// Address ↔ view state
// ---------------------------------------------------------------------------

/** The metrics view state from the address's query string. */
export function parseMetricsQuery(query) {
  const q = new URLSearchParams(query ?? '')
  const range = PRESETS.some(([k]) => k === q.get('range')) || q.get('range') === 'custom' ? q.get('range') : DEFAULT_RANGE
  const date = (k) => (DATE_RE.test(q.get(k) ?? '') ? q.get(k) : null)
  return {
    project: q.get('project') || null,
    prd: q.get('prd') || null,
    range,
    from: range === 'custom' ? date('from') : null,
    to: range === 'custom' ? date('to') : null,
  }
}

/** The address of a metrics view; the range stays fixed while drilling. */
export function metricsHash(s) {
  const q = new URLSearchParams()
  if (s.project) q.set('project', s.project)
  if (s.prd) q.set('prd', s.prd)
  q.set('range', s.range)
  if (s.range === 'custom') {
    if (s.from) q.set('from', s.from)
    if (s.to) q.set('to', s.to)
  }
  return `#metrics?${q}`
}

/** [from, to) as ISO for the API. Custom days are local: from its midnight, through the end of `to`. */
export function rangeBounds(s, now = Date.now()) {
  if (s.range === 'custom') {
    const from = s.from ? new Date(`${s.from}T00:00:00`) : null
    let to = null
    if (s.to) {
      to = new Date(`${s.to}T00:00:00`)
      to.setDate(to.getDate() + 1)
    }
    return { from: from && !Number.isNaN(+from) ? from.toISOString() : null, to: to && !Number.isNaN(+to) ? to.toISOString() : null }
  }
  const ms = PRESETS.find(([k]) => k === s.range)?.[2]
  return { from: ms == null ? null : new Date(now - ms).toISOString(), to: null }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function fmtCost(v) {
  return v == null || Number.isNaN(Number(v)) ? '—' : `$${Number(v).toFixed(4)}`
}

export function fmtInt(v) {
  return v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toLocaleString()
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1)

function fmtDur(ms) {
  const s = Math.round(Number(ms ?? 0) / 1000)
  if (s < 120) return `${s}s`
  const m = Math.round(s / 60)
  return m < 120 ? `${m}m` : `${(m / 60).toFixed(1)}h`
}

/** "cost recorded for 12 of 15 runs" (same wording as the CLI). */
export function coverageText(runs) {
  const total = Number(runs?.total ?? 0)
  if (!total) return 'no runs in this range'
  const part = (n, what) => (n === total ? `${what} recorded for all ${total} runs` : `${what} recorded for ${n} of ${total} runs`)
  return runs.costRecorded === runs.tokensRecorded
    ? part(runs.costRecorded, 'cost and tokens')
    : `${part(runs.costRecorded, 'cost')}; ${part(runs.tokensRecorded, 'tokens')}`
}

// ---------------------------------------------------------------------------
// Runs (also used by the task detail panel)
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

export function runsTable(runs, { withTask = true } = {}) {
  return `
  <div class="table-wrap"><table>
    <thead><tr><th>Time</th>${withTask ? '<th>Task</th>' : ''}<th>Step</th><th>Role</th><th>Model</th><th>Tokens in/out</th><th>Cost</th><th>Duration</th><th>Outcome</th></tr></thead>
    <tbody>${runs.map((r) => runRow(r, withTask)).join('')}</tbody>
  </table></div>`
}

function roleStatsHtml(m) {
  const roles = Array.isArray(m?.roles) ? m.roles : []
  const runs = Array.isArray(m?.recentRuns) ? m.recentRuns : []
  return `
    <section class="metrics-sec">
      <h3 class="metrics-h">By role <span class="muted">(all projects, runs in range)</span></h3>
      ${roles.length ? `<div class="table-wrap"><table>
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
      </table></div>` : `<div class="empty">No runs in this range.</div>`}
    </section>
    <section class="metrics-sec">
      <h3 class="metrics-h">Recent runs <span class="muted">(latest 50, all projects)</span></h3>
      ${runs.length ? runsTable(runs) : `<div class="empty">No runs recorded yet — telemetry appears once workers execute tasks.</div>`}
    </section>`
}

// ---------------------------------------------------------------------------
// The scoped view
// ---------------------------------------------------------------------------

function breadcrumbHtml(s, m) {
  const crumbs = [{ label: 'All projects', href: metricsHash({ ...s, project: null, prd: null }) }]
  if (m.scope.project) crumbs.push({ label: m.scope.project.name, href: metricsHash({ ...s, project: m.scope.project.id, prd: null }), archived: m.scope.project.archived })
  if (m.scope.prd) crumbs.push({ label: m.scope.prd.title, href: metricsHash({ ...s, project: m.scope.project?.id, prd: m.scope.prd.id }) })
  return `<nav class="crumbs" aria-label="Metrics scope"><ol>${crumbs
    .map((c, i) => {
      const last = i === crumbs.length - 1
      const arch = c.archived ? ' <span class="pill skipped">archived</span>' : ''
      return `<li>${last ? `<span aria-current="page">${esc(c.label)}</span>${arch}` : `<a href="${esc(c.href)}">${esc(c.label)}</a>${arch}`}</li>`
    })
    .join('')}</ol></nav>`
}

function rangeHtml(s) {
  const base = new URLSearchParams()
  if (s.project) base.set('project', s.project)
  if (s.prd) base.set('prd', s.prd)
  const btn = (key, label) => {
    const on = s.range === key
    return `<a class="btn sm${on ? ' primary' : ''}" href="${esc(metricsHash({ ...s, range: key }))}"${on ? ' aria-current="true"' : ''}>${esc(label)}</a>`
  }
  return `
  <div class="range-bar" role="group" aria-label="Time range">
    ${PRESETS.map(([k, label]) => btn(k, label)).join('')}
    ${btn('custom', 'Custom')}
    ${s.range === 'custom' ? `
    <form class="range-custom" data-metrics-custom data-base="${esc(base.toString())}">
      <label>From <input type="date" name="from" value="${esc(s.from ?? '')}" data-fkey="metrics-from"></label>
      <label>Through <input type="date" name="to" value="${esc(s.to ?? '')}" data-fkey="metrics-to"></label>
      <button type="submit" class="sm">Apply</button>
    </form>` : ''}
  </div>`
}

function rangeLabel(m) {
  const fmt = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  if (!m.range.from && !m.range.to) return 'all time'
  return `${m.range.from ? fmt(m.range.from) : 'the beginning'} → ${m.range.to ? fmt(m.range.to) : 'now'}`
}

/** The retention notice, dated in the viewer's time zone like the range label (core retentionText). */
export function retentionMessage(r) {
  if (!r?.purgedBefore) return null
  const day = new Date(r.purgedBefore).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  return `Detail before ${day} was cleaned up${r.partial ? ' in some projects' : ''}; totals for this range may be incomplete.`
}

function tile(val, label, sub = '') {
  return `<div class="stat-card"><div class="stat-val">${val}</div><div class="stat-label">${esc(label)}</div>${sub ? `<div class="stat-sub muted">${sub}</div>` : ''}</div>`
}

function tilesHtml(t) {
  const states = Object.entries(t.tasks.byState ?? {}).filter(([, n]) => n > 0)
  return `
  <div class="stat-row">
    ${tile(Number(t.tasks.total), 'tasks created', states.length ? states.map(([s, n]) => `${esc(s.replace(/_/g, ' '))} ${Number(n)}`).join(' · ') : '')}
    ${tile(Number(t.runs.total), 'runs')}
    ${tile(esc(fmtDur(t.runs.durationMs)), 'runtime')}
    ${tile(esc(fmtCost(t.runs.costUsd)), 'cost', `${Number(t.runs.costRecorded)} of ${Number(t.runs.total)} runs recorded`)}
    ${tile(`${esc(fmtInt(t.runs.inputTokens))} / ${esc(fmtInt(t.runs.outputTokens))}`, 'tokens in / out', `${Number(t.runs.tokensRecorded)} of ${Number(t.runs.total)} runs recorded`)}
    ${tile(`<span class="ok-txt">${Number(t.verifications.pass)}</span> / <span class="bad-txt">${Number(t.verifications.fail)}</span>`, 'verifications pass / fail')}
  </div>`
}

const BREAKDOWN_TITLE = { project: 'By project', prd: 'By PRD', subtree: 'By part of this PRD' }

function rowName(r, s) {
  const pill = r.archived ? ' <span class="pill skipped">archived</span>' : ''
  const state = r.state && r.kind !== 'project' ? ` ${stateTag(r.state)}` : ''
  if (r.drill) {
    const href = metricsHash({ ...s, project: r.drill.project, prd: r.drill.prd ?? null })
    return `<a href="${esc(href)}" data-fkey="mrow:${esc(r.kind)}:${esc(r.id ?? '')}">${esc(r.label)}</a>${pill}${state}`
  }
  if (r.kind === 'subtree' && r.id) return `<a href="${esc(hooks.taskHref(r.id))}">${esc(r.label)}</a>${state}`
  return `<span class="${r.kind === 'loose' || r.kind === 'self' ? 'muted' : ''}">${esc(r.label)}</span>${state}`
}

function breakdownHtml(m, s) {
  const rows = m.breakdown.rows
  const title = BREAKDOWN_TITLE[m.breakdown.level] ?? 'Breakdown'
  if (!rows.length) return `<section class="metrics-sec"><h2 class="metrics-h">${esc(title)}</h2><div class="empty">Nothing in this range.</div></section>`
  const hint = m.breakdown.level === 'subtree' ? 'Open a part to see its task.' : 'Choose a row to drill down; the time range stays the same.'
  return `
  <section class="metrics-sec">
    <h2 class="metrics-h">${esc(title)}</h2>
    <div class="table-wrap" data-skey="metrics-breakdown"><table class="breakdown">
      <caption class="muted">${esc(hint)} Totals above are the sum of these rows.</caption>
      <thead><tr><th scope="col">Name</th><th scope="col">Tasks</th><th scope="col">Runs</th><th scope="col">Runtime</th><th scope="col">Cost</th><th scope="col">Tokens in / out</th><th scope="col">Verify pass / fail</th></tr></thead>
      <tbody>${rows.map((r) => {
        const t = r.totals
        return `
        <tr>
          <th scope="row" class="bd-name">${rowName(r, s)}</th>
          <td class="num" data-label="Tasks">${Number(t.tasks.total)}</td>
          <td class="num" data-label="Runs">${Number(t.runs.total)}</td>
          <td class="num" data-label="Runtime">${esc(fmtDur(t.runs.durationMs))}</td>
          <td class="num" data-label="Cost" title="${esc(`cost recorded for ${t.runs.costRecorded} of ${t.runs.total} runs`)}">${esc(fmtCost(t.runs.costUsd))}${t.runs.costRecorded < t.runs.total ? ` <span class="muted">(${Number(t.runs.costRecorded)}/${Number(t.runs.total)})</span>` : ''}</td>
          <td class="num" data-label="Tokens">${esc(fmtInt(t.runs.inputTokens))} / ${esc(fmtInt(t.runs.outputTokens))}</td>
          <td class="num" data-label="Verify">${Number(t.verifications.pass)} / ${Number(t.verifications.fail)}</td>
        </tr>`
      }).join('')}
      </tbody>
    </table></div>
  </section>`
}

/** Render the Metrics view for the address query `query`. */
export async function renderMetricsView($view, query, isCurrent) {
  const s = parseMetricsQuery(query)
  const b = rangeBounds(s)
  const q = new URLSearchParams()
  if (b.from) q.set('from', b.from)
  if (b.to) q.set('to', b.to)
  if (s.project) q.set('project', s.project)
  if (s.prd) q.set('prd', s.prd)
  let m
  try {
    m = await api(`/api/metrics/scoped?${q}`, { silent: true })
  } catch (err) {
    if (!isCurrent()) return
    const gone = err?.status === 404 || err?.status === 400
    $view.innerHTML = `${rangeHtml(s)}<div class="empty">${gone ? esc(err.detail || 'This scope no longer exists.') : 'Could not load metrics. Retrying on the next event…'}
      <p><a href="${esc(metricsHash({ ...s, project: null, prd: null }))}">Back to all projects</a></p></div>`
    return
  }
  const legacy = await api(`/api/metrics${b.from ? `?since=${encodeURIComponent(b.from)}` : ''}`, { silent: true }).catch(() => null)
  if (!isCurrent()) return

  // keep a half-typed custom range across live refreshes
  const form = $view.querySelector('form[data-metrics-custom]')
  const typed = form && form.contains(document.activeElement) ? { from: form.elements.from.value, to: form.elements.to.value } : null

  preserveUi($view, () => {
    $view.innerHTML = `
    <div class="metrics-head">
      ${breadcrumbHtml(s, m)}
      ${rangeHtml(s)}
      <div class="muted range-label">Range: ${esc(rangeLabel(m))} <span class="mono">[${esc(m.range.from ?? '…')}, ${esc(m.range.to ?? '…')})</span></div>
    </div>
    ${retentionMessage(m.retention) ? `<div class="retention-note" role="note">${esc(retentionMessage(m.retention))}</div>` : ''}
    ${tilesHtml(m.totals)}
    <p class="muted coverage">${esc(capitalize(coverageText(m.totals.runs)))}. Tasks count when created in the range; runs and verifications count by their own time.</p>
    ${breakdownHtml(m, s)}
    <details class="metrics-sec metrics-legacy" data-okey="metrics-legacy">
      <summary>Role stats and recent runs</summary>
      ${legacy ? roleStatsHtml(legacy) : `<div class="empty">Could not load role stats.</div>`}
    </details>`
  })
  if (typed) {
    const f = $view.querySelector('form[data-metrics-custom]')
    if (f) {
      f.elements.from.value = typed.from
      f.elements.to.value = typed.to
    }
  }
}
