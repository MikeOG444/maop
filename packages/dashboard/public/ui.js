// Shared rendering pieces: state and status tags, the Needs-you list, the
// pool banner, in-page dialogs, and re-rendering that keeps focus, caret and
// scroll where the owner left them.

import { esc, relTime } from './util.js'

export const STATE_GROUP_CLS = {
  intake: 'g-queued', tasked: 'g-queued', planning: 'g-queued', ready: 'g-queued',
  executing: 'g-active',
  delivered: 'g-review', verifying: 'g-review',
  verified: 'g-verified', presented: 'g-verified',
  done: 'g-done',
  blocked: 'g-attention', awaiting_approval: 'g-attention',
  failed: 'g-failed', canceled: 'g-failed', superseded: 'g-failed',
}

/** A task's lifecycle state. A presented task that needs the owner says so in plain words. */
export function stateTag(state, requiresAck = false) {
  if (state === 'presented' && requiresAck) return `<span class="tag g-attention">awaiting your acknowledgment</span>`
  const cls = STATE_GROUP_CLS[state] ?? ''
  return `<span class="tag ${cls}">${esc(String(state).replace(/_/g, ' '))}</span>`
}

/** Status kinds (server progress.ts) → visual group. */
export const STATUS_CLS = {
  running: 's-running',
  prerequisite: 's-wait', children: 's-wait', capacity: 's-wait', queued: 's-wait', retry: 's-wait',
  review: 's-verified',
  configuration: 's-problem', pool: 's-problem', handoff: 's-problem', blocked: 's-problem',
  owner: 's-owner',
  draft: 's-muted',
  done: 's-done',
  ended: 's-ended',
}

export function statusTag(status) {
  if (!status) return ''
  return `<span class="stag ${STATUS_CLS[status.kind] ?? ''}">${esc(status.label)}</span>`
}

/** One line: label, then the reason and next step when known. */
export function statusLine(status, { taskHref } = {}) {
  if (!status) return ''
  const waits = taskHref && status.waitingOn?.length
    ? `<div class="st-waits">Waiting on ${status.waitingOn.map((w) => `<a href="${esc(taskHref(w.id))}">${esc(w.title)}</a> <span class="muted">(${esc(w.state.replace(/_/g, ' '))})</span>`).join(', ')}</div>`
    : ''
  return `
    <div class="st-line">
      ${statusTag(status)}
      ${status.step && status.kind !== 'done' && status.kind !== 'ended' ? `<span class="muted st-step">step: ${esc(status.step)}</span>` : ''}
      ${status.reason && !(waits && status.reason.startsWith('Waiting on')) ? `<span class="st-reason">${esc(status.reason)}</span>` : ''}
    </div>
    ${waits}
    ${status.next ? `<div class="st-next">Next: ${esc(status.next)}</div>` : ''}`
}

/** The prominent "Needs you" list. */
export function needsYouHtml(items, { taskHref, title = 'Needs you', scoped = false } = {}) {
  if (!items?.length) return ''
  return `
  <section class="needs-you" id="needs-you" aria-labelledby="needs-you-h">
    <h2 id="needs-you-h">${esc(title)} <span class="ny-count">${items.length}</span></h2>
    <ul class="ny-list">${items.map((i) => {
      const href = i.kind === 'decision' ? `#decisions/${encodeURIComponent(i.id)}` : taskHref(i.id)
      const action = i.kind === 'decision' ? 'Decide' : 'Review and acknowledge'
      const where = [
        !scoped && i.prd ? `PRD <a href="#prd/${encodeURIComponent(i.prd.id)}">${esc(i.prd.title)}</a>` : '',
        i.task && (i.kind === 'decision' || i.task.id !== i.id) ? `task <a href="${esc(taskHref(i.task.id))}">${esc(i.task.title)}</a>` : '',
      ].filter(Boolean).join(' · ')
      return `
      <li class="ny-item">
        <div class="ny-main">
          <span class="ny-label">${esc(i.label)}</span>
          <b class="ny-title">${esc(i.title)}</b>
          ${where ? `<span class="ny-where">${where}</span>` : ''}
          <span class="muted ny-time" title="${esc(i.createdAt)}">${esc(relTime(i.createdAt))}</span>
        </div>
        <a class="btn primary ny-act" href="${esc(href)}" data-fkey="ny:${esc(i.kind)}:${esc(i.id)}">${esc(action)}</a>
      </li>`
    }).join('')}</ul>
  </section>`
}

/** Why the worker pool is holding waiting work, with what to do about it. */
export function poolBannerHtml(problem, { taskHref } = {}) {
  if (!problem) return ''
  const tasks = problem.tasks?.length
    ? `<div class="pb-tasks">Holding: ${problem.tasks.map((t) => `<a href="${esc(taskHref(t.id))}">${esc(t.title)}</a>`).join(', ')}</div>`
    : ''
  return `
  <div class="pool-banner" role="status">
    <b>${problem.kind === 'pool' ? 'Workers cannot start' : 'Blocked by configuration'}</b>
    <div>${esc(problem.message)}</div>
    ${problem.next ? `<div class="st-next">Next: ${esc(problem.next)}</div>` : ''}
    ${tasks}
    <div><a href="#workers">Open the worker pool</a></div>
  </div>`
}

// ---------------------------------------------------------------------------
// Re-render without losing the owner's place
// ---------------------------------------------------------------------------

function attrSel(name, value) {
  return `[${name}="${String(value).replace(/["\\]/g, '\\$&')}"]`
}

/**
 * Run render() (which replaces root's content) and put back what it would
 * otherwise destroy: the focused element (matched by data-fkey), its caret,
 * the scroll offsets of [data-skey] elements, and open/closed <details data-okey>.
 */
export function preserveUi(root, render) {
  const active = document.activeElement
  let key = null
  let sel = null
  if (active && root.contains(active)) {
    key = active.getAttribute('data-fkey')
    if (key && typeof active.selectionStart === 'number') {
      sel = [active.selectionStart, active.selectionEnd, active.selectionDirection ?? 'none']
    }
  }
  const scrolls = [...root.querySelectorAll('[data-skey]')].map((el) => [el.getAttribute('data-skey'), el.scrollLeft, el.scrollTop])
  const opens = [...root.querySelectorAll('details[data-okey]')].map((el) => [el.getAttribute('data-okey'), el.open])
  render()
  for (const [k, open] of opens) {
    const el = root.querySelector(attrSel('data-okey', k))
    if (el) el.open = open
  }
  for (const [k, left, top] of scrolls) {
    const el = root.querySelector(attrSel('data-skey', k))
    if (el) {
      el.scrollLeft = left
      el.scrollTop = top
    }
  }
  if (key) {
    const el = root.querySelector(attrSel('data-fkey', key))
    if (el && el !== document.activeElement) {
      el.focus({ preventScroll: true })
      if (sel && typeof el.setSelectionRange === 'function') {
        try {
          el.setSelectionRange(sel[0], sel[1], sel[2])
        } catch {
          /* element type without a caret */
        }
      }
    }
  }
}

export function findByKey(root, key) {
  return root.querySelector(attrSel('data-fkey', key))
}

// ---------------------------------------------------------------------------
// In-page dialogs (never window.prompt: it blocks the page and live updates)
// ---------------------------------------------------------------------------

/**
 * Ask for one line of text in a modal <dialog>. Resolves to the trimmed
 * text, or null when canceled. `required` refuses an empty answer.
 */
export function askText({ title, label, value = '', required = false, okLabel = 'OK', multiline = false }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog')
    dlg.className = 'ask'
    const field = multiline
      ? `<textarea id="ask-field" rows="3">${esc(value)}</textarea>`
      : `<input type="text" id="ask-field" value="${esc(value)}" autocomplete="name">`
    dlg.innerHTML = `
      <form method="dialog">
        <h2>${esc(title)}</h2>
        <label for="ask-field">${esc(label)}</label>
        ${field}
        <div class="ask-err" role="alert"></div>
        <div class="ask-actions">
          <button type="button" value="cancel" data-ask-cancel>Cancel</button>
          <button type="submit" class="primary" value="ok">${esc(okLabel)}</button>
        </div>
      </form>`
    document.body.appendChild(dlg)
    const input = dlg.querySelector('#ask-field')
    const opener = document.activeElement
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      dlg.close?.()
      dlg.remove()
      if (opener && document.contains(opener)) opener.focus?.({ preventScroll: true })
      resolve(result)
    }
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault()
      const text = input.value.trim()
      if (required && !text) {
        dlg.querySelector('.ask-err').textContent = 'This is required.'
        input.focus()
        return
      }
      done(text)
    })
    dlg.querySelector('[data-ask-cancel]').addEventListener('click', () => done(null))
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault()
      done(null)
    })
    if (typeof dlg.showModal === 'function') dlg.showModal()
    else dlg.setAttribute('open', '')
    input.focus()
  })
}

/** The acting human, "human:<name>", asked once and remembered. Null when the owner cancels. */
export async function identity() {
  let name = null
  try {
    name = localStorage.getItem('maop.name')
  } catch {
    /* storage unavailable — ask every time */
  }
  if (!name) {
    name = await askText({
      title: 'Who is acting?',
      label: 'Your name, recorded on the shared record with every action you take',
      required: true,
      okLabel: 'Continue',
    })
    if (!name) return null
    try {
      localStorage.setItem('maop.name', name)
    } catch {
      /* fine — session-only identity */
    }
  }
  return `human:${name}`
}
