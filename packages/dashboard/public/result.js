// The PRD's code result on the PRD page: repository, published branch, base,
// integrated commit, diff stat + diff, verification evidence, workspace and
// ready-to-copy commands, plus the owner's explicit actions (merge, push, add
// remote, retry a failed publication). Fed by GET /api/prds/:id/result;
// actions POST to /api/prds/:id/result/<merge|push|remote|publish>. prd.js paints the slot from the
// cache on every refresh, then this module refreshes it in place.

import { api, toast } from './api.js'
import { esc, shortId } from './util.js'
import { askText, identity } from './ui.js'

const cache = new Map() // rootId → { view, at, diff: view-with-diff | null }
const inflight = new Set()
const REFRESH_MS = 3000
let wired = false

export function resultSlotHtml(rootId) {
  const hit = cache.get(rootId)
  return `<section class="prd-sec res-code" id="code-result" data-result-root="${esc(rootId)}" aria-labelledby="code-h">
    ${hit ? viewHtml(hit) : '<h2 id="code-h">Code result</h2><div class="muted">Loading…</div>'}
  </section>`
}

/** Fetch the result (throttled) and repaint the slot. */
export async function refreshResult(rootId, force = false) {
  wire()
  const hit = cache.get(rootId)
  if (!force && hit && Date.now() - hit.at < REFRESH_MS) return paintSlot(rootId)
  if (inflight.has(rootId)) return
  inflight.add(rootId)
  try {
    const view = await api(`/api/prds/${encodeURIComponent(rootId)}/result`, { silent: true })
    const prev = cache.get(rootId)
    cache.set(rootId, { view, at: Date.now(), diff: prev?.diff && prev.diff.commit === view.commit ? prev.diff : null, open: prev?.open ?? false })
  } catch {
    /* keep the last known view */
  } finally {
    inflight.delete(rootId)
  }
  paintSlot(rootId)
}

function paintSlot(rootId) {
  const el = document.querySelector(`#code-result[data-result-root="${CSS.escape(rootId)}"]`)
  const hit = cache.get(rootId)
  if (!el || !hit) return
  el.innerHTML = viewHtml(hit)
}

function copyRow(label, cmd) {
  if (!cmd) return ''
  return `<div class="res-cmd"><span class="muted">${esc(label)}</span><code>${esc(cmd)}</code><button type="button" class="ghost" data-copy="${esc(cmd)}">Copy</button></div>`
}

/** The integration checkout MAOP rebuilds on each attempt (exported for tests). */
export const REBUILT_LABEL = 'rebuilt by MAOP on each attempt — don’t edit here'
export function isRebuiltWorkspace(path) {
  return typeof path === 'string' && /\.integrate\/?$/.test(path)
}

function viewHtml({ view: v, diff, open }) {
  const head = `<h2 id="code-h">Code result</h2>`
  if (v.status === 'inline' || v.status === 'no-code') return `${head}<div class="muted">${esc(v.message)}</div>`
  const pill = {
    published: '<span class="pill pass">published</span>',
    verified: '<span class="pill pass">verified</span>',
    verifying: '<span class="pill skipped">verifying</span>',
    conflict: '<span class="pill fail">integration conflict</span>',
    pending: '<span class="pill skipped">pending</span>',
  }[v.status] ?? ''
  const rows = [
    ['Repository', v.repo],
    ['Base', v.base ? `${v.base.branch ?? '(detached)'} @ ${v.base.commit.slice(0, 12)}` : null],
    ['Commit', v.commit ? `${v.commit.slice(0, 12)}${v.hubBranch ? ` · MAOP hub branch ${v.hubBranch}` : ''}` : null],
    ['Published as', v.published?.branch ?? null],
    ['Workspace', v.workspace ? `${v.workspace}${isRebuiltWorkspace(v.workspace) ? ` (${REBUILT_LABEL})` : ''}` : null],
  ].filter(([, x]) => x)
  const facts = rows.length
    ? `<dl class="res-facts">${rows.map(([k, x]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(x)}</dd>`).join('')}</dl>`
    : ''
  const conflict = v.conflict
    ? `<div class="res-combined bad"><b>${esc(v.conflict.children.map((c) => c.title).join(' and '))}</b> change the same lines in
        <span class="mono">${esc(v.conflict.files.join(', '))}</span>. The task stays open. Rework one child on top of the other's verified work, or replan:</div>
      ${(v.conflict.commands ?? []).map((cmd) => copyRow(cmd.includes(' rework ') ? 'rework' : 'replan', cmd)).join('')}`
    : ''
  const ver = v.verification
    ? `<details class="res-preview"><summary>Verification ${esc(ver_(v.verification))}</summary>
        <ul class="res-crit">${v.verification.criteria.map((c) => `<li><span class="pill ${c.status === 'pass' ? 'pass' : 'fail'}">${esc(c.status)}</span> ${esc(c.criterion)}${c.evidence ? ` <span class="muted">— ${esc(c.evidence)}</span>` : ''}</li>`).join('')}</ul>
        ${v.checks.map((c) => `<div class="muted">check ${esc(c.name)}: ${esc(c.status)}${c.detail ? ` — ${esc(c.detail)}` : ''}</div>`).join('')}
        ${v.verification.evidence ? `<div class="muted">${esc(v.verification.evidence)}</div>` : ''}
      </details>`
    : ''
  const parts = v.delivery?.links?.length
    ? `<div class="muted">Includes ${v.delivery.links.map((l) => esc(l.title)).join(', ')}</div>`
    : ''
  const stat = v.diff
    ? `<details class="res-preview" data-result-diff ${open ? 'open' : ''}><summary>${v.diff.files.length} file${v.diff.files.length === 1 ? '' : 's'} changed</summary>
        <pre>${esc(v.diff.stat)}</pre>
        ${diff?.diff?.diff != null ? `<pre class="res-diff">${esc(diff.diff.diff)}${diff.diff.truncated ? `\n… diff truncated (${diff.diff.bytes} bytes); use the diff command below` : ''}</pre>` : open ? '<div class="muted">Loading the diff…</div>' : ''}
      </details>`
    : ''
  const cmds = [
    copyRow('switch', v.commands.switch),
    copyRow('diff', v.commands.diff),
    copyRow('log', v.commands.log),
    copyRow('open', v.commands.open),
    v.commands.open && isRebuiltWorkspace(v.workspace) ? `<div class="muted">That folder is ${esc(REBUILT_LABEL)}: to change the result, revise a task instead.</div>` : '',
  ].join('')
  const canAct = v.status === 'published'
  // where the files are: the project folder shows the owner's own branch, so the
  // result is opened as its own folder (a worktree of the result branch)
  const files = canAct && v.published
    ? v.local?.exists
      ? `<div class="res-files">
          <div><b>Your files</b> are in <code>${esc(v.local.path)}</code>
            <button type="button" class="ghost" data-copy="${esc(v.local.path)}">Copy path</button></div>
          <div class="muted">Branch ${esc(v.local.branch ?? 'detached')}${v.local.dirty ? ` · ${esc(String(v.local.dirty))} uncommitted change(s)` : ''}${v.local.behind ? ' · a newer result is available' : ''}. Nothing was merged; your project folder is unchanged.</div>
          <div class="res-actions">
            <button type="button" data-result-action="reveal-finder">Show in Finder</button>
            <button type="button" data-result-action="reveal-vscode">Open in VS Code</button>
            ${v.local.behind ? '<button type="button" class="ghost" data-result-action="open">Update to the newest result</button>' : ''}
          </div>
        </div>`
      : `<div class="res-files">
          <div><b>Your files</b> are on branch <code>${esc(v.published.branch)}</code>, not on the branch your project folder has checked out, so you won't see them there yet.</div>
          <div class="res-actions">
            <button type="button" data-result-action="open">Open locally</button>
            <span class="muted">Makes a folder next to your project with the result checked out. Nothing is merged.</span>
          </div>
        </div>`
    : ''
  const pubFailed = v.publication?.status === 'failed'
  const retry = pubFailed
    ? `<div class="res-actions">
        <button type="button" data-result-action="publish">Retry publish</button>
        <span class="muted">Attempt ${esc(String(v.publication.attempts))} failed: ${esc(v.publication.error ?? 'unknown error')}.
          ${v.publication.nextRetryAt ? `MAOP retries automatically at ${esc(new Date(v.publication.nextRetryAt).toLocaleString())}.` : 'MAOP stopped retrying automatically.'}</span>
      </div>`
    : ''
  // merge / push are offered only while not done for this result (commands.merge / commands.push)
  const merged = v.merged
    ? `<div class="res-done">Merged into <b>${esc(v.merged.into)}</b> at <span class="mono">${esc(v.merged.commit.slice(0, 12))}</span>${v.merged.fastForward ? ' (fast-forward)' : ''}.</div>`
    : ''
  const pushed = (v.pushed ?? []).map((p) => `<div class="res-done">Pushed <span class="mono">${esc(p.branch)}</span> to <b>${esc(p.remote)}</b>.</div>`).join('')
  const actions = canAct
    ? `${merged}${pushed}<div class="res-actions">
        ${v.commands.merge ? `<button type="button" data-result-action="merge">Merge into ${esc(v.base?.branch ?? 'base')}</button>` : ''}
        ${v.commands.push ? `<button type="button" data-result-action="push" ${v.remotes.length ? '' : 'disabled title="No remote configured: add one first"'}>Push ${esc(v.published.branch)}</button>` : ''}
        <button type="button" class="ghost" data-result-action="remote">Add remote…</button>
        <span class="muted">Nothing is merged or pushed unless you ask; each action is recorded.</span>
      </div>`
    : ''
  const history = v.actions.filter((a) => a.kind !== 'maop.publish' || a.status !== 'succeeded')
  const log = history.length
    ? `<ul class="res-log">${history.map((a) => {
        const r = a.result ?? {}
        const why = r.refused ?? r.error ?? ''
        return `<li><span class="pill ${a.status === 'succeeded' ? 'pass' : a.status === 'failed' ? 'fail' : 'skipped'}">${esc(a.status)}</span> ${esc(a.kind.replace('maop.', ''))}${why ? ` <span class="muted">— ${esc(why)}</span>` : ''}</li>`
      }).join('')}</ul>`
    : ''
  return `${head}
    <div class="res-combined ${v.status === 'published' || v.status === 'verified' ? 'ok' : v.status === 'conflict' ? 'bad' : 'pending'}">${pill} ${esc(v.message)}</div>
    ${conflict}${files}${facts}${parts}${stat}${ver}${cmds}${retry}${actions}${log}`
}

function ver_(v) {
  return `${v.verdict} by ${v.by} · ${shortId(v.id)}`
}

async function openLocal(rootId, kind) {
  const by = await identity()
  if (!by) return
  const reveal = kind.startsWith('reveal-')
  const body = reveal ? { by, app: kind === 'reveal-finder' ? 'finder' : 'vscode' } : { by }
  try {
    const out = await api(`/api/prds/${encodeURIComponent(rootId)}/result/${reveal ? 'reveal' : 'open'}`, { body })
    if (!reveal) toast(out.created ? `Opened locally at ${out.path}` : out.updated ? 'Local copy updated' : `Local copy is at ${out.path}`, 'ok')
    if (out.note) toast(out.note, 'ok')
    cache.set(rootId, { ...(cache.get(rootId) ?? {}), view: out.result, at: Date.now() })
    paintSlot(rootId)
  } catch {
    /* api() already showed the error */
  }
}

async function runAction(rootId, kind) {
  if (kind === 'open' || kind.startsWith('reveal-')) return openLocal(rootId, kind)
  const by = await identity()
  if (!by) return
  const body = { by }
  if (kind === 'remote') {
    const url = await askText({ title: 'Add a remote', label: 'Repository URL (the remote is named origin)', required: true, okLabel: 'Add remote' })
    if (!url) return
    body.name = 'origin'
    body.url = url.trim()
  }
  try {
    const out = await api(`/api/prds/${encodeURIComponent(rootId)}/result/${kind}`, { body })
    const r = out.action.result ?? {}
    if (out.action.status === 'succeeded') toast(`${kind} ${out.reused ? 'was already done' : 'done'}`, 'ok')
    else if (out.action.status === 'failed') toast(`${kind} not done: ${r.refused ?? r.error ?? 'see the record'}`)
    cache.set(rootId, { ...(cache.get(rootId) ?? {}), view: out.result, at: Date.now() })
    paintSlot(rootId)
  } catch {
    /* api() already showed the error */
  }
}

async function loadDiff(rootId) {
  try {
    const view = await api(`/api/prds/${encodeURIComponent(rootId)}/result?diff=1`, { silent: true })
    const hit = cache.get(rootId)
    if (hit) cache.set(rootId, { ...hit, diff: { commit: view.commit, diff: view.diff } })
  } catch {
    /* the stat stays */
  }
  paintSlot(rootId)
}

function wire() {
  if (wired) return
  wired = true
  document.addEventListener('click', (e) => {
    const copy = e.target.closest?.('#code-result [data-copy]')
    if (copy) {
      navigator.clipboard?.writeText(copy.dataset.copy).then(() => toast('Copied', 'ok'), () => toast('Copy failed'))
      return
    }
    const act = e.target.closest?.('#code-result [data-result-action]')
    if (act) {
      const rootId = act.closest('#code-result').dataset.resultRoot
      runAction(rootId, act.dataset.resultAction)
    }
  })
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target
      if (!(d instanceof HTMLElement) || !d.matches?.('#code-result [data-result-diff]')) return
      const rootId = d.closest('#code-result').dataset.resultRoot
      const hit = cache.get(rootId)
      if (!hit) return
      hit.open = d.open
      if (d.open && !hit.diff) loadDiff(rootId)
    },
    true
  )
}
