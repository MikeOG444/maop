// @vitest-environment happy-dom
//
// The PRD page's per-child results: a child's code branch lives in MAOP's hub
// copy of the repository, so it is labelled as a hub branch, not shown as if
// it were a branch of the owner's checkout.
import { expect, it } from 'vitest'

it('labels a verified child commit as a MAOP hub branch, not a branch of the owner repo', async () => {
  const { deliverableRow } = await import('../public/prd.js')
  const div = document.createElement('div')
  div.innerHTML = deliverableRow({
    status: 'verified',
    taskId: 't_kid',
    title: 'Add greet',
    deliveryId: 'd_1',
    verificationId: 'v_1',
    attempt: 1,
    revision: 1,
    kind: 'git',
    repo: '/Users/me/app',
    branch: 'task/t_kid',
    commit: 'c'.repeat(40),
    summary: 'greet module',
    href: '/api/deliveries/d_1',
    preview: null,
  })
  const git = div.querySelector('.res-git').textContent
  expect(git).toContain('MAOP hub branch task/t_kid')
  expect(git).toContain('not a branch in that checkout')
  expect(git).not.toMatch(/\/Users\/me\/app · task\/t_kid/)
})
