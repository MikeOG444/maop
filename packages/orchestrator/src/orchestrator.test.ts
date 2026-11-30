// Regression tests for the orchestrator's routing pass — in particular the
// role-pin dispatch gate (docs/catalog.md "Versions and pins"): a pin that
// exists but no longer matches the catalog's current content-hash version
// must hold the task in 'tasked' with a once-per-task+role advisory note;
// no pin means unrestricted dispatch. Also the delivered-stall note
// (authority.md §4.3): a delivered task whose only online verifyRole holder
// is its own deliverer gets a one-time advisory note, since claimNext
// refuses self-verification and the task would otherwise stall silently.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EVENT, MaopConfigSchema, Store, type MaopConfig, type Task } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog, type Catalog } from '@maop/catalog'
import { Orchestrator } from './orchestrator.ts'
import { ANY_VERSION, READY_HANDOFF } from '../../core/test/helpers.ts'

let store: Store
let catalog: Catalog
let catalogDir: string
let config: MaopConfig
let orchestrator: Orchestrator

beforeEach(() => {
  store = new Store(':memory:')
  catalogDir = mkdtempSync(join(tmpdir(), 'maop-orch-test-'))
  scaffoldDefaultCatalog(catalogDir)
  catalog = loadCatalog(catalogDir)
  config = { ...MaopConfigSchema.parse({}), root: catalogDir }
  orchestrator = new Orchestrator({ config, store, catalog })
})

afterEach(() => {
  store.close()
  rmSync(catalogDir, { recursive: true, force: true })
})

function createDispatchableTask(role = 'implementer'): Task {
  return store.createTask(
    { ...READY_HANDOFF,
      title: 'Implement widget',
      outcome: 'Widget implemented and committed on the task branch',
      owner: 'human:mike',
      role,
      verifyRole: 'verifier',
      acceptanceCriteria: ['tests pass'],
    },
    'human:mike'
  )
}

function noteTexts(taskId: string): string[] {
  return store
    .listEvents({ taskId, limit: 1000 })
    .filter((e) => e.type === EVENT.NOTE)
    .map((e) => String((e.data as { text?: string } | null)?.text ?? ''))
}

describe('tasked → ready routing and the role-pin gate', () => {
  it('dispatches an unpinned role as-is (no pin = unrestricted)', () => {
    const task = createDispatchableTask()
    expect(store.getRolePin('implementer')).toBeNull()
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('ready')
  })

  it('dispatches when the pin matches the current catalog version', () => {
    const current = catalog.getRole('implementer')!.version
    store.pinRole('implementer', current, 'human:mike')
    const task = createDispatchableTask()
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('ready')
  })

  it('holds the task in tasked when the pin differs from the current version, with one advisory note', () => {
    const current = catalog.getRole('implementer')!.version
    const stale = 'a'.repeat(64) // approved version no longer on disk
    store.pinRole('implementer', stale, 'human:mike')
    const task = createDispatchableTask()

    orchestrator.tick()
    const after = store.getTask(task.id)!
    expect(after.state).toBe('tasked')
    const notes = noteTexts(task.id).filter((t) => t.includes('not the approved pinned version'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain(`role implementer version ${current} is not the approved pinned version ${stale}`)
    expect(notes[0]).toContain('maop roles pin implementer')

    // once per task+role: further ticks neither dispatch nor repeat the note
    orchestrator.tick()
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('tasked')
    expect(noteTexts(task.id).filter((t) => t.includes('not the approved pinned version'))).toHaveLength(1)
  })

  it('resumes dispatch after the current version is re-approved', () => {
    store.pinRole('implementer', 'b'.repeat(64), 'human:mike')
    const task = createDispatchableTask()
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('tasked')

    // human re-approves the edited role (what `maop roles pin implementer` records)
    store.pinRole('implementer', catalog.getRole('implementer')!.version, 'human:mike')
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('ready')
  })

  it('still routes role-less tasks to planning, pin or no pin', () => {
    store.pinRole('implementer', 'c'.repeat(64), 'human:mike')
    const task = store.createTask(
      { ...READY_HANDOFF,
        title: 'Figure out the widget',
        outcome: 'A plan for the widget exists',
        owner: 'human:mike',
      },
      'human:mike'
    )
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('planning')
  })
})

describe('delivered-stall note (authority.md §4.3)', () => {
  /** create -> tick (tasked→ready) -> claim execute as agentId -> deliver. */
  function deliverTask(agentId: string): Task {
    const task = createDispatchableTask()
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('ready')
    const asg = store.claimNext({ roleVersions: ANY_VERSION, agentId, roles: ['implementer'] })
    if (!asg) throw new Error('expected an execute claim, got null')
    const res = store.completeStep(
      asg.claim.token,
      {
        status: 'delivered',
        artifact: { kind: 'git', branch: 'task/widget', commit: 'abc1234', summary: 'widget implemented' },
        checks: [{ name: 'tsc', status: 'pass' }],
      },
      agentId
    )
    if (!res.ok) throw new Error(`deliver failed: ${res.reason}`)
    const after = store.getTask(task.id)!
    expect(after.state).toBe('delivered')
    return after
  }

  function stallNotes(taskId: string): string[] {
    return noteTexts(taskId).filter((t) => t.includes('Verification stalled'))
  }

  it('notes once when the only online verifyRole holder is the deliverer, naming the self-verify refusal', () => {
    store.upsertWorker({ id: 'agent:A', name: 'A', roles: ['implementer', 'verifier'], runner: 'mock' })
    const task = deliverTask('agent:A')

    orchestrator.tick()
    const notes = stallNotes(task.id)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('no independent verifier online for role verifier')
    expect(notes[0]).toContain('agent:A')
    expect(notes[0]).toContain('refuses self-verification')

    // advisory de-duplication: a second tick neither moves the task nor repeats the note
    orchestrator.tick()
    expect(store.getTask(task.id)!.state).toBe('delivered')
    expect(stallNotes(task.id)).toHaveLength(1)
  })

  it('notes (without the self-verify clause) when no online worker holds the verify role at all', () => {
    store.upsertWorker({ id: 'agent:A', name: 'A', roles: ['implementer'], runner: 'mock' })
    const task = deliverTask('agent:A')

    orchestrator.tick()
    const notes = stallNotes(task.id)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('no independent verifier online for role verifier')
    expect(notes[0]).not.toContain('refuses self-verification')
  })

  it('records no stall note for a fresh task once an independent verifier is online', () => {
    store.upsertWorker({ id: 'agent:A', name: 'A', roles: ['implementer', 'verifier'], runner: 'mock' })
    store.upsertWorker({ id: 'agent:B', name: 'B', roles: ['verifier'], runner: 'mock' })
    const task = deliverTask('agent:A')

    orchestrator.tick()
    orchestrator.tick()
    expect(stallNotes(task.id)).toHaveLength(0)
    expect(store.getTask(task.id)!.state).toBe('delivered') // B has not claimed; just no false stall
  })
})
