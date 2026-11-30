import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { EVENT, Store } from '../src/index.ts'

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

describe('external action outbox', () => {
  it('enqueueExternalAction is idempotent on the key: one row, same id returned', () => {
    const first = store.enqueueExternalAction({
      kind: 'email',
      payload: { to: 'client@example.com', subject: 'hello' },
      idempotencyKey: 'email:t1:rev1',
    })
    const second = store.enqueueExternalAction({
      kind: 'email',
      payload: { to: 'client@example.com', subject: 'hello (retried enqueue)' },
      idempotencyKey: 'email:t1:rev1',
    })
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(second!.id).toBe(first!.id)

    const count = store.db
      .prepare(`SELECT COUNT(*) AS n FROM external_actions WHERE idempotency_key = ?`)
      .get('email:t1:rev1') as { n: number }
    expect(count.n).toBe(1)
    expect(store.getExternalActionByKey('email:t1:rev1')!.status).toBe('pending')
  })

  it('claimNextExternalAction marks the action in_flight and it is not re-claimable', () => {
    store.enqueueExternalAction({ kind: 'email', payload: { n: 1 }, idempotencyKey: 'only-one' })

    const claimed = store.claimNextExternalAction()
    expect(claimed).not.toBeNull()
    expect(claimed!.idempotencyKey).toBe('only-one')
    expect(claimed!.status).toBe('in_flight')
    expect(store.getExternalActionByKey('only-one')!.status).toBe('in_flight')

    expect(store.claimNextExternalAction()).toBeNull()
  })

  it('claimNextExternalAction honors the kinds filter', () => {
    store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'k-email' })
    store.enqueueExternalAction({ kind: 'payment', payload: {}, idempotencyKey: 'k-payment' })

    expect(store.claimNextExternalAction(['webhook'])).toBeNull()
    const claimed = store.claimNextExternalAction(['payment'])
    expect(claimed!.idempotencyKey).toBe('k-payment')
    expect(store.getExternalActionByKey('k-email')!.status).toBe('pending')
  })

  it('resolveExternalAction records the result and appends action.resolved', () => {
    const action = store.enqueueExternalAction({
      kind: 'email',
      payload: { to: 'client@example.com' },
      idempotencyKey: 'resolve-me',
    })!
    store.claimNextExternalAction()
    store.resolveExternalAction(action.id, 'succeeded', { messageId: 'msg_123' })

    const after = store.getExternalActionByKey('resolve-me')!
    expect(after.status).toBe('succeeded')
    expect(after.result).toEqual({ messageId: 'msg_123' })

    const types = store.listEvents({ limit: 1000 }).map((e) => e.type)
    expect(types).toContain(EVENT.ACTION_ENQUEUED)
    expect(types).toContain(EVENT.ACTION_RESOLVED)
  })

  it('listUnreconciledActions returns in_flight and unknown actions only', () => {
    const a = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'a' })!
    const b = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'b' })!
    const c = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'c' })!
    const d = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'd' })!

    // a: in_flight (claimed, outcome pending); b: unknown after a crash; c: succeeded; d: untouched pending
    store.db.prepare(`UPDATE external_actions SET status = 'in_flight' WHERE id = ?`).run(a.id)
    store.db.prepare(`UPDATE external_actions SET status = 'in_flight' WHERE id = ?`).run(b.id)
    store.resolveExternalAction(b.id, 'unknown')
    store.db.prepare(`UPDATE external_actions SET status = 'in_flight' WHERE id = ?`).run(c.id)
    store.resolveExternalAction(c.id, 'succeeded', { ok: true })

    const unreconciled = store.listUnreconciledActions()
    expect(new Set(unreconciled.map((x) => x.id))).toEqual(new Set([a.id, b.id]))
    expect(unreconciled.every((x) => x.status === 'in_flight' || x.status === 'unknown')).toBe(true)
    expect(unreconciled.map((x) => x.id)).not.toContain(d.id)
  })

  it('resolveExternalAction resolves only an open action: a late failed never overwrites succeeded', () => {
    const action = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'once' })!
    expect(store.resolveExternalAction(action.id, 'failed', { error: 'not claimed' })).toBe(false) // still pending
    store.claimNextExternalAction()
    expect(store.resolveExternalAction(action.id, 'succeeded', { ok: true })).toBe(true)
    expect(store.resolveExternalAction(action.id, 'failed', { error: 'late duplicate' })).toBe(false)
    expect(store.getExternalActionByKey('once')).toMatchObject({ status: 'succeeded', result: { ok: true } })
    expect(store.listEvents({ limit: 1000 }).filter((e) => e.type === EVENT.ACTION_RESOLVED)).toHaveLength(1)
  })

  it('reclaimExternalAction is a compare-and-set: only one taker of an abandoned action', () => {
    const action = store.enqueueExternalAction({ kind: 'email', payload: {}, idempotencyKey: 'abandoned' })!
    store.claimNextExternalAction()
    store.db.prepare(`UPDATE external_actions SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(action.id)
    const seen = store.getExternalActionByKey('abandoned')!
    const first = store.reclaimExternalAction(seen)
    expect(first).toMatchObject({ id: action.id, status: 'in_flight' })
    expect(first!.updatedAt).not.toBe(seen.updatedAt)
    expect(store.reclaimExternalAction(seen)).toBeNull() // a second process read the same row: it loses
    expect(store.reclaimExternalAction({ ...seen, status: 'pending' })).toBeNull() // pending is claimed, not reclaimed
  })

  it('carries taskId and decisionId through the record', () => {
    const action = store.enqueueExternalAction({
      kind: 'email',
      payload: { body: 'approved send' },
      idempotencyKey: 'linked',
      taskId: 't_abc',
      decisionId: 'dec_xyz',
    })!
    expect(action.taskId).toBe('t_abc')
    expect(action.decisionId).toBe('dec_xyz')
  })
})
