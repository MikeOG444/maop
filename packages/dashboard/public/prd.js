// The parent PRD as the progress view: what is running, what is waiting and
// why, what needs the owner, the verified results, a live workflow map, and
// the task list. Fed by GET /api/prds/:id (server progress.ts).

import { api } from './api.js'
import { esc, shortId } from './util.js'
import { refreshResult, resultSlotHtml } from './result.js'
import { needsYouHtml, poolBannerHtml, preserveUi, stateTag, statusLine, statusTag, STATUS_CLS } from './ui.js'
import { withProject } from './projects.js'
import { draftsHtml, newPrdBarHtml } from './newprd.js'

// Per-PRD view state that must survive live refreshes.
const views = new Map() // rootId → { zoom, collapsed:Set, selected, showMap }
let current = null // { data, nodes: Map(id → node), parentOf: Map(id → parentId) }
let hoverId = null
let hooks = { taskHref: (id) => `#board?task=${encodeURIComponent(id)}`, resultHref: (id) => `#board?result=${encodeURIComponent(id)}`, connected: () => true }

export function initPrd(opts) {
  hooks = { ...hooks, ...opts }
  document.addEventListener('click', onClick)
  document.addEventListener('mouseover', onHover)
  document.addEventListener('mouseout', onHoverOut)
  document.addEventListener('focusin', onFocus)
  document.addEventListener('focusout', onBlur)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideTip()
  })
  window.addEventListener('resize', () => current && drawArrows())
  window.addEventListener('scroll', hideTip, true)
}

function viewState(rootId) {
  if (!views.has(rootId)) views.set(rootId, { zoom: 1, collapsed: new Set(), selected: null, showMap: true })
  return views.get(rootId)
}

// ---------------------------------------------------------------------------
// PRD list (no id)
// ---------------------------------------------------------------------------

export function prdCardsHtml(prds) {
  if (!prds.length) return ''
  return `<div class="prd-strip">${prds.map((p) => {
    const pct = p.descendants ? Math.round((100 * p.verified) / p.descendants) : 0
    const bits = [
      p.running ? `${p.running} running` : '',
      p.waiting ? `${p.waiting} waiting` : '',
      p.blocked ? `<span class="hot-txt">${p.blocked} blocked</span>` : '',
      p.needsYou ? `<span class="hot-txt">${p.needsYou} need${p.needsYou === 1 ? 's' : ''} you</span>` : '',
    ].filter(Boolean).join(' · ')
    // the PRD's own problem (e.g. its planning cannot start) belongs on its card too
    const own = p.status && ['pool', 'configuration', 'blocked', 'handoff', 'owner'].includes(p.status.kind)
      ? `<span class="prd-line">${statusTag(p.status)}</span>`
      : ''
    return `
    <a class="prd-card" href="#prd/${encodeURIComponent(p.id)}" data-fkey="prd:${esc(p.id)}">
      <span class="prd-kicker">PRD</span>
      <span class="prd-title">${esc(p.title)}</span>
      <span class="prd-line">${stateTag(p.state)} ${p.result === 'verified' ? '<span class="pill pass">result verified</span>' : p.result === 'pending' ? '<span class="pill skipped">result pending</span>' : ''}</span>
      ${own}
      <span class="prd-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
      <span class="prd-line muted">${p.verified}/${p.descendants} verified${bits ? ` · ${bits}` : ''}</span>
    </a>`
  }).join('')}</div>`
}

async function renderPrdList($view, isCurrent) {
  const prds = await api(withProject('/api/prds'))
  if (!isCurrent()) return
  preserveUi($view, () => {
    $view.innerHTML = newPrdBarHtml() + draftsHtml(prds) + (prds.length
      ? `<h2 class="view-h">PRDs</h2>${prdCardsHtml([...prds].reverse())}`
      : `<div class="empty">No PRDs yet. Choose <b>New PRD</b> to paste or upload one, or run <code>npm run maop -- intake &lt;file&gt; --dispatch</code>; it appears here as it is planned.</div>`)
  })
}

// ---------------------------------------------------------------------------
// PRD progress view
// ---------------------------------------------------------------------------

export async function renderPrdView($view, id, isCurrent) {
  if (!id) return renderPrdList($view, isCurrent)
  let data
  try {
    data = await api(`/api/prds/${encodeURIComponent(id)}`, { silent: true })
  } catch (err) {
    if (!isCurrent()) return
    if (err?.status === 404) {
      current = null
      $view.innerHTML = `<div class="empty">That PRD no longer exists — it may have been purged. <a href="#prd">See all PRDs</a>.</div>`
      return
    }
    // unreachable for now: keep showing the last state we had (and the
    // reconnecting notice) rather than throwing the owner's view away
    const known = current && (current.data.root.task.id === id || current.nodes.has(id))
    if (known) paint($view, current.data)
    else $view.innerHTML = `<div class="empty">Could not load this PRD. Retrying on the next event…</div>`
    return
  }
  if (!isCurrent()) return
  // a task id resolves to its PRD: keep the address on the PRD itself
  if (data.root.task.id !== id) {
    history.replaceState(null, '', location.hash.replace(`prd/${encodeURIComponent(id)}`, `prd/${encodeURIComponent(data.root.task.id)}`))
    hooks.canonical?.(data.root.task.id) // replaceState fires no hashchange: tell the router
  }
  const nodes = new Map()
  const parentOf = new Map()
  const index = (n, parent) => {
    nodes.set(n.task.id, n)
    if (parent) parentOf.set(n.task.id, parent.task.id)
    n.children.forEach((c) => index(c, n))
  }
  index(data.root, null)
  current = { data, nodes, parentOf }
  paint($view, data)
}

function paint($view, data) {
  const { nodes } = current
  const vs = viewState(data.root.task.id)

  preserveUi($view, () => {
    $view.innerHTML = `
      ${headerHtml(data)}
      ${needsYouHtml(data.needsYou, { taskHref: hooks.taskHref, title: 'Needs you on this PRD', scoped: true })}
      ${poolBannerHtml(data.pool, { taskHref: hooks.taskHref })}
      ${resultsHtml(data)}
      ${resultSlotHtml(data.root.task.id)}
      ${mapHtml(data, vs)}
      ${listHtml(data)}`
  })
  layoutMap()
  refreshResult(data.root.task.id)
  if (hoverId && nodes.has(hoverId)) {
    const el = document.querySelector(`.mn[data-map-node="${CSS.escape(hoverId)}"]`)
    if (el && (el.matches(':hover') || el.contains(document.activeElement))) showTip(el, hoverId)
    else hideTip()
  }
}

function headerHtml(data) {
  const r = data.root
  const c = data.counts
  const parts = [
    `${c.running} running`,
    `${c.waiting} waiting`,
    c.blocked ? `<span class="hot-txt">${c.blocked} blocked</span>` : '',
    c.needsYou ? `<span class="hot-txt">${c.needsYou} need${c.needsYou === 1 ? 's' : ''} you</span>` : '',
    `${c.verified} of ${c.total} verified`,
  ].filter(Boolean)
  return `
  <div class="prd-head">
    <div class="prd-kicker">PRD <a href="#prd" class="muted">all PRDs</a></div>
    <h1 class="prd-h1">${esc(r.task.title)}</h1>
    <div class="prd-sub">${stateTag(r.task.state, r.requiresAck)} <span>${parts.join(' · ')}</span>
      <a href="${esc(hooks.taskHref(r.task.id))}" data-fkey="prd-audit">Audit history</a></div>
    <div class="prd-status">${statusLine(r.status, { taskHref: hooks.taskHref })}</div>
    ${hooks.connected() ? '' : `<div class="live-off" role="status">Live feed reconnecting — refreshing every 5 s until it is back.</div>`}
  </div>`
}

function versionText(d) {
  const bits = [`attempt ${d.attempt}`, d.revision != null ? `rev ${d.revision}` : '']
  if (d.commit) bits.push(`commit <span class="mono">${esc(d.commit.slice(0, 12))}</span>`)
  else if (d.contentSha256) bits.push(`content <span class="mono">${esc(d.contentSha256.slice(0, 12))}</span>`)
  return bits.filter(Boolean).join(' · ')
}

export function deliverableRow(d) {
  if (d.status === 'unavailable') {
    return `<li class="res-item"><a href="${esc(hooks.taskHref(d.taskId))}">${esc(d.title)}</a> <span class="pill fail">unavailable</span>
      <div class="muted">Its verified version (${esc(shortId(d.deliveryId))}) is no longer stored — it may have been purged.</div></li>`
  }
  if (d.status !== 'verified') {
    return `<li class="res-item"><a href="${esc(hooks.taskHref(d.taskId))}">${esc(d.title)}</a> <span class="pill skipped">pending</span>
      <span class="muted">${esc(d.state.replace(/_/g, ' '))}</span></li>`
  }
  // a child's branch lives in MAOP's hub copy of the repository, not in the
  // owner's checkout (only the PRD's verified result is published there)
  const git = d.kind === 'git' && (d.repo || d.branch)
    ? `<div class="muted res-git">${d.branch ? `MAOP hub branch <span class="mono">${esc(d.branch)}</span>` : 'MAOP hub'}${d.repo ? ` <span class="muted">(hub copy of <span class="mono">${esc(d.repo)}</span>; not a branch in that checkout)</span>` : ''}</div>`
    : ''
  return `
  <li class="res-item">
    <a href="${esc(hooks.taskHref(d.taskId))}">${esc(d.title)}</a>
    <span class="pill pass" title="verification ${esc(d.verificationId)}">verified</span>
    <span class="muted res-ver">${versionText(d)}</span>
    <div>${esc(d.summary ?? '')}</div>
    ${git}
    <div class="res-actions">
      <a href="${esc(hooks.resultHref(d.deliveryId))}" data-fkey="res:${esc(d.deliveryId)}">Open verified version</a>
      <a href="${esc(d.href)}" target="_blank" rel="noopener" class="muted">raw record</a>
    </div>
    ${d.preview ? `<details class="res-preview" data-okey="pv:${esc(d.deliveryId)}"><summary>Preview</summary><pre>${esc(d.preview)}${d.previewTruncated ? '\n…' : ''}</pre></details>` : ''}
  </li>`
}

function resultsHtml(data) {
  const c = data.combined
  const total = data.deliverables.length
  const done = data.deliverables.filter((d) => d.status === 'verified').length
  const combined = c.status === 'verified'
    ? `<div class="res-combined ok">
        <b>Combined result verified</b> <span class="muted res-ver">${versionText(c)}</span>
        <div>${esc(c.summary ?? '')}</div>
        <div class="res-actions"><a href="${esc(hooks.resultHref(c.deliveryId))}" data-fkey="res:${esc(c.deliveryId)}">Open the combined result</a>
          <a href="${esc(c.href)}" target="_blank" rel="noopener" class="muted">raw record</a></div>
        ${c.preview ? `<details class="res-preview" data-okey="pv:${esc(c.deliveryId)}"><summary>Preview</summary><pre>${esc(c.preview)}${c.previewTruncated ? '\n…' : ''}</pre></details>` : ''}
      </div>`
    : c.status === 'unavailable'
      ? `<div class="res-combined bad"><b>Combined result unavailable</b> — its verified version is no longer stored (it may have been purged).</div>`
      : `<div class="res-combined pending"><b>Final result pending</b> — ${done} of ${total} deliverables verified; the combined result is ready once the PRD itself passes verification.</div>`
  return `
  <section class="prd-sec" aria-labelledby="res-h">
    <h2 id="res-h">Results</h2>
    ${combined}
    ${total ? `<ul class="res-list">${data.deliverables.map(deliverableRow).join('')}</ul>` : '<div class="muted">No executable work planned yet.</div>'}
  </section>`
}

// ---------------------------------------------------------------------------
// Workflow map
// ---------------------------------------------------------------------------

/** Column per dependency level among siblings (deps outside the sibling set are drawn, not laid out). */
function columns(children) {
  const ids = new Set(children.map((c) => c.task.id))
  const level = new Map()
  const byId = new Map(children.map((c) => [c.task.id, c]))
  const visit = (c, stack) => {
    if (level.has(c.task.id)) return level.get(c.task.id)
    if (stack.has(c.task.id)) return 0
    stack.add(c.task.id)
    const deps = c.task.deps.filter((d) => ids.has(d))
    const l = deps.length ? 1 + Math.max(...deps.map((d) => visit(byId.get(d), stack))) : 0
    stack.delete(c.task.id)
    level.set(c.task.id, l)
    return l
  }
  children.forEach((c) => visit(c, new Set()))
  const cols = []
  for (const c of children) (cols[level.get(c.task.id)] ??= []).push(c)
  return cols.filter(Boolean)
}

/** The deps a node draws arrows for: its children are shown by containment instead. */
function drawnDeps(n) {
  const kids = new Set(n.children.map((c) => c.task.id))
  return n.task.deps.filter((d) => !kids.has(d))
}

function nodeBox(n, vs, { head = false } = {}) {
  const t = n.task
  const s = n.status
  const act = s.ownerAction?.kind === 'decision'
    ? `<a class="mn-act" href="#decisions/${encodeURIComponent(s.ownerAction.id)}">Decide</a>`
    : s.ownerAction?.kind === 'ack'
      ? `<a class="mn-act" href="${esc(hooks.taskHref(t.id))}">Acknowledge</a>`
      : ''
  const result = n.verified ? `<a class="mn-act" href="${esc(hooks.resultHref(n.verified.deliveryId))}">Result</a>` : ''
  const kind = t.kind === 'root' ? 'PRD' : t.kind === 'brief' ? 'brief' : ''
  return `
  <div class="mn ${STATUS_CLS[s.kind] ?? ''}${vs.selected === t.id ? ' sel' : ''}${head ? ' mn-head' : ''}" data-map-node="${esc(t.id)}">
    <a class="mn-main" href="${esc(hooks.taskHref(t.id))}" data-map-select="${esc(t.id)}" data-fkey="node:${esc(t.id)}" aria-describedby="maptip">
      ${kind ? `<span class="mn-kind">${kind}</span>` : ''}
      <span class="mn-title">${esc(t.title)}</span>
      <span class="mn-status">${statusTag(s)}</span>
    </a>
    ${act || result ? `<span class="mn-acts">${act}${result}</span>` : ''}
  </div>`
}

function groupHtml(n, vs) {
  const id = n.task.id
  const collapsed = vs.collapsed.has(id)
  const toggle = `<button class="mg-toggle" data-map-toggle="${esc(id)}" aria-expanded="${!collapsed}" data-fkey="toggle:${esc(id)}"
    title="${collapsed ? 'Expand' : 'Collapse'} ${esc(n.task.title)}">${collapsed ? '▸' : '▾'}</button>`
  if (collapsed) {
    const all = []
    const walk = (x) => x.children.forEach((c) => (all.push(c), walk(c)))
    walk(n)
    const v = all.filter((x) => ['verified', 'presented', 'done'].includes(x.task.state)).length
    const hot = all.filter((x) => ['owner', 'blocked', 'configuration', 'pool', 'handoff'].includes(x.status.kind)).length
    return `<div class="mg collapsed" data-map-group="${esc(id)}">
      <div class="mg-top">${toggle}${nodeBox(n, vs, { head: true })}</div>
      <div class="mg-sum muted">${all.length} inside · ${v} verified${hot ? ` · <span class="hot-txt">${hot} need attention</span>` : ''}</div>
    </div>`
  }
  return `<div class="mg" data-map-group="${esc(id)}">
    <div class="mg-top">${toggle}${nodeBox(n, vs, { head: true })}</div>
    <div class="mg-cols">${columns(n.children).map((col) => `
      <div class="mg-col">${col.map((c) => (c.children.length ? groupHtml(c, vs) : nodeBox(c, vs))).join('')}</div>`).join('')}
    </div>
  </div>`
}

function mapHtml(data, vs) {
  const rootId = data.root.task.id
  const pct = Math.round(vs.zoom * 100)
  return `
  <section class="prd-sec map-sec" aria-labelledby="map-h">
    <h2 id="map-h">
      <button class="mg-toggle" data-map-show aria-expanded="${vs.showMap}" data-fkey="map-show">${vs.showMap ? '▾' : '▸'}</button>
      Workflow map
    </h2>
    ${vs.showMap ? `
    <div class="map-toolbar" role="toolbar" aria-label="Map controls">
      <button data-map-zoom="out" data-fkey="zoom-out" aria-label="Zoom out">−</button>
      <span class="map-zoom" aria-live="polite">${pct}%</span>
      <button data-map-zoom="in" data-fkey="zoom-in" aria-label="Zoom in">+</button>
      <button data-map-zoom="reset" data-fkey="zoom-reset">Reset</button>
      <button data-map-expand="all" data-fkey="expand-all">Expand all</button>
      <button data-map-expand="none" data-fkey="collapse-all">Collapse briefs</button>
      <span class="map-legend muted">
        <span class="lg s-running">running</span><span class="lg s-wait">waiting</span><span class="lg s-owner">needs you</span>
        <span class="lg s-problem">blocked</span><span class="lg s-verified">verified</span><span class="lg s-done">done</span>
        <span class="lg-arrow">→ prerequisite</span>
      </span>
    </div>
    <div class="map-viewport" data-skey="map:${esc(rootId)}" tabindex="-1">
      <div class="map-sizer">
        <div class="map-canvas" style="transform:scale(${vs.zoom})">
          <svg class="map-arrows" aria-hidden="true"></svg>
          ${groupHtml(data.root, vs)}
        </div>
      </div>
    </div>` : ''}
  </section>`
}

/** Size the scroll area to the zoomed canvas and draw the prerequisite arrows. */
function layoutMap() {
  const canvas = document.querySelector('.map-canvas')
  if (!canvas || !current) return
  const sizer = canvas.parentElement
  const vs = viewState(current.data.root.task.id)
  sizer.style.width = `${Math.ceil(canvas.offsetWidth * vs.zoom)}px`
  sizer.style.height = `${Math.ceil(canvas.offsetHeight * vs.zoom)}px`
  drawArrows()
}

/** The element showing a task: itself, or the nearest collapsed brief holding it. */
function visibleEl(id) {
  let cur = id
  while (cur) {
    const el = document.querySelector(`.mn[data-map-node="${CSS.escape(cur)}"]`)
    if (el) return el
    cur = current.parentOf.get(cur)
  }
  return null
}

function drawArrows() {
  const canvas = document.querySelector('.map-canvas')
  const svg = canvas?.querySelector('.map-arrows')
  if (!svg || !current) return
  const z = viewState(current.data.root.task.id).zoom
  const base = canvas.getBoundingClientRect()
  const box = (el) => {
    const r = el.getBoundingClientRect()
    return { x: (r.left - base.left) / z, y: (r.top - base.top) / z, w: r.width / z, h: r.height / z }
  }
  const paths = []
  for (const [id, n] of current.nodes) {
    const to = visibleEl(id)
    if (!to) continue
    for (const dep of drawnDeps(n)) {
      const from = visibleEl(dep)
      if (!from || from === to) continue
      const a = box(from)
      const b = box(to)
      const x1 = a.x + a.w
      const y1 = a.y + a.h / 2
      const x2 = b.x
      const y2 = b.y + b.h / 2
      const dx = Math.max(24, Math.abs(x2 - x1) / 2)
      const satisfied = n.prerequisites.find((p) => p.id === dep)?.satisfied
      paths.push(`<path class="arrow ${satisfied ? 'ok' : 'wait'}" data-from="${esc(dep)}" data-to="${esc(id)}"
        d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2 - 6},${y2}" marker-end="url(#ah-${satisfied ? 'ok' : 'wait'})"/>`)
    }
  }
  svg.setAttribute('width', String(canvas.offsetWidth))
  svg.setAttribute('height', String(canvas.offsetHeight))
  svg.innerHTML = `
    <defs>
      <marker id="ah-ok" viewBox="0 0 8 8" refX="2" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L8,4 L0,8 z" class="ah ok"/></marker>
      <marker id="ah-wait" viewBox="0 0 8 8" refX="2" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L8,4 L0,8 z" class="ah wait"/></marker>
    </defs>
    ${paths.join('')}`
  highlight(hoverId ?? viewState(current.data.root.task.id).selected)
}

function highlight(id) {
  for (const el of document.querySelectorAll('.map-arrows .arrow.hl')) el.classList.remove('hl')
  for (const el of document.querySelectorAll('.mn.blocker')) el.classList.remove('blocker')
  if (!id || !current?.nodes.has(id)) return
  for (const el of document.querySelectorAll('.map-arrows .arrow')) {
    if (el.dataset.to === id || el.dataset.from === id) el.classList.add('hl')
  }
  for (const w of current.nodes.get(id).status.waitingOn ?? []) visibleEl(w.id)?.classList.add('blocker')
}

// ---------------------------------------------------------------------------
// Hover / focus details
// ---------------------------------------------------------------------------

function tipEl() {
  let tip = document.getElementById('maptip')
  if (!tip) {
    tip = document.createElement('div')
    tip.id = 'maptip'
    tip.className = 'map-tip hidden'
    tip.setAttribute('role', 'tooltip')
    document.body.appendChild(tip)
  }
  return tip
}

function tipHtml(n) {
  const s = n.status
  const waits = s.waitingOn?.length ? s.waitingOn.map((w) => `${esc(w.title)} <span class="muted">(${esc(w.state.replace(/_/g, ' '))})</span>`).join(', ') : ''
  const prereqs = n.prerequisites.filter((p) => !n.children.some((c) => c.task.id === p.id))
  return `
    <div class="tip-title">${esc(n.task.title)}</div>
    <div>${statusTag(s)} ${stateTag(n.task.state, n.requiresAck)}</div>
    ${s.step ? `<div><span class="muted">Current step:</span> ${esc(s.step)}</div>` : ''}
    ${s.reason ? `<div><span class="muted">Why:</span> ${esc(s.reason)}</div>` : ''}
    ${waits ? `<div><span class="muted">Waiting on:</span> ${waits}</div>` : ''}
    ${s.next ? `<div><span class="muted">What unblocks it:</span> ${esc(s.next)}</div>` : ''}
    ${prereqs.length && !waits ? `<div><span class="muted">Prerequisites:</span> ${prereqs.map((p) => `${esc(p.title)}${p.satisfied ? ' ✓' : ''}`).join(', ')}</div>` : ''}
    <div class="muted tip-hint">Enter or click to open</div>`
}

function showTip(el, id) {
  const n = current?.nodes.get(id)
  if (!n) return
  const tip = tipEl()
  tip.innerHTML = tipHtml(n)
  tip.classList.remove('hidden')
  const r = el.getBoundingClientRect()
  const tw = Math.min(320, window.innerWidth - 16)
  tip.style.maxWidth = `${tw}px`
  let left = r.left
  if (left + tw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - tw - 8)
  const below = r.bottom + 6
  tip.style.left = `${left}px`
  tip.style.top = `${below}px`
  const th = tip.offsetHeight
  if (below + th > window.innerHeight - 8) tip.style.top = `${Math.max(8, r.top - th - 6)}px`
  highlight(id)
}

function hideTip() {
  const tip = document.getElementById('maptip')
  if (tip) tip.classList.add('hidden')
}

function nodeOf(target) {
  return target.closest?.('.mn[data-map-node]')
}

function onHover(e) {
  const el = nodeOf(e.target)
  if (!el) return
  hoverId = el.dataset.mapNode
  showTip(el, hoverId)
}

function onHoverOut(e) {
  const el = nodeOf(e.target)
  if (!el || el.contains(e.relatedTarget)) return
  if (el.contains(document.activeElement)) return
  hoverId = null
  hideTip()
  highlight(current ? viewState(current.data.root.task.id).selected : null)
}

function onFocus(e) {
  const el = nodeOf(e.target)
  if (!el) return
  hoverId = el.dataset.mapNode
  showTip(el, hoverId)
}

function onBlur(e) {
  const el = nodeOf(e.target)
  if (!el || el.contains(e.relatedTarget)) return
  hoverId = null
  hideTip()
}

function onClick(e) {
  const t = e.target
  const sel = t.closest?.('[data-map-select]')
  if (sel && current) {
    viewState(current.data.root.task.id).selected = sel.dataset.mapSelect
    for (const el of document.querySelectorAll('.mn.sel')) el.classList.remove('sel')
    sel.closest('.mn')?.classList.add('sel')
    hideTip()
    return // the link itself opens the task
  }
  if (!current) return
  const vs = viewState(current.data.root.task.id)
  const toggle = t.closest?.('[data-map-toggle]')
  if (toggle) {
    const id = toggle.dataset.mapToggle
    if (vs.collapsed.has(id)) vs.collapsed.delete(id)
    else vs.collapsed.add(id)
    rerender()
    return
  }
  if (t.closest?.('[data-map-show]')) {
    vs.showMap = !vs.showMap
    rerender()
    return
  }
  const zoom = t.closest?.('[data-map-zoom]')
  if (zoom) {
    const how = zoom.dataset.mapZoom
    vs.zoom = how === 'reset' ? 1 : Math.min(2, Math.max(0.4, Math.round((vs.zoom + (how === 'in' ? 0.1 : -0.1)) * 10) / 10))
    rerender()
    return
  }
  const expand = t.closest?.('[data-map-expand]')
  if (expand) {
    vs.collapsed.clear()
    if (expand.dataset.mapExpand === 'none') {
      for (const [id, n] of current.nodes) if (n.children.length && id !== current.data.root.task.id) vs.collapsed.add(id)
    }
    rerender()
  }
}

/** Re-render the open PRD from the data already loaded (local view changes). */
function rerender() {
  const $view = document.getElementById('view')
  if (!current || !$view.querySelector('.map-sec')) return
  const vs = viewState(current.data.root.task.id)
  preserveUi($view, () => {
    $view.querySelector('.map-sec').outerHTML = mapHtml(current.data, vs)
  })
  layoutMap()
}

// ---------------------------------------------------------------------------
// Task list (always available beside the map)
// ---------------------------------------------------------------------------

function listItem(n) {
  const t = n.task
  const kind = t.kind === 'brief' ? '<span class="chip">brief</span>' : ''
  const body = `
    <div class="tl-row">
      ${kind}
      <a href="${esc(hooks.taskHref(t.id))}" data-fkey="tl:${esc(t.id)}"><b>${esc(t.title)}</b></a>
      ${stateTag(t.state, n.requiresAck)}
      ${t.role ? `<span class="chip">${esc(t.role)}</span>` : ''}
      ${n.status.ownerAction?.kind === 'decision' ? `<a class="btn primary sm" href="#decisions/${encodeURIComponent(n.status.ownerAction.id)}">Decide</a>` : ''}
      ${n.status.ownerAction?.kind === 'ack' ? `<a class="btn primary sm" href="${esc(hooks.taskHref(t.id))}">Acknowledge</a>` : ''}
      ${n.verified ? `<a href="${esc(hooks.resultHref(n.verified.deliveryId))}" class="pill pass">verified result</a>` : ''}
    </div>
    <div class="tl-status">${statusLine(n.status, { taskHref: hooks.taskHref })}</div>`
  if (!n.children.length) return `<li class="tl-item">${body}</li>`
  return `<li class="tl-item">${body}<ul class="tl-list">${n.children.map(listItem).join('')}</ul></li>`
}

function listHtml(data) {
  return `
  <section class="prd-sec" aria-labelledby="tl-h">
    <h2 id="tl-h">Tasks</h2>
    ${data.root.children.length ? `<ul class="tl-list tl-top">${data.root.children.map(listItem).join('')}</ul>` : '<div class="muted">Being planned — tasks appear here as the planner creates them.</div>'}
  </section>`
}
