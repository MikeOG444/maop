// Regression: normal intake used to drop acceptance criteria (there was no
// way to record them), so a released PRD reached the verifier with none and
// the verifier derived its own. Intake now records the full handoff, resolving
// the PRD's own criteria, scope and deliverables, or refuses to dispatch.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { loadConfig, Store, VERSIONED_DOC_RE } from '@maop/core'
import { CliError } from '../src/args.ts'
import { cmdIntake, extractHandoff } from '../src/commands/intake.ts'

let dir: string
let cwd: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maop-intake-'))
  writeFileSync(join(dir, 'maop.config.json'), JSON.stringify({ project: 'docs' }))
  cwd = process.cwd()
  process.chdir(dir)
})
afterEach(() => {
  process.chdir(cwd)
  rmSync(dir, { recursive: true, force: true })
})

const PRD = `# Launch notes

Intro.

## Scope

Documentation only. No code changes.

## Deliverables

A quickstart page as Markdown text.

## Acceptance criteria

- The quickstart is at most 300 words.
- Every command in the quickstart exists in the product facts.

## Acceptance checks

| Scenario | Expected result |
|---|---|
| **First run** | The page shows a safe first run |
`

function tasks(): ReturnType<Store['listTasks']> {
  const store = new Store(loadConfig(dir).dbPath)
  try {
    return store.listTasks()
  } finally {
    store.close()
  }
}

it('extracts criteria with stable ids and source lines, scope and deliverable from the PRD', () => {
  const h = extractHandoff(PRD, 'doc:/x.md@sha256:' + 'a'.repeat(64))
  expect(h.criteria.map((c) => [c.id, c.text])).toEqual([
    ['PRD-1', 'The quickstart is at most 300 words.'],
    ['PRD-2', 'Every command in the quickstart exists in the product facts.'],
    ['PRD-3', 'First run: The page shows a safe first run'],
  ])
  expect(h.criteria[0]!.source).toBe('doc:/x.md@sha256:' + 'a'.repeat(64) + '#L15')
  expect(h.scope).toBe('Documentation only. No code changes.')
  expect(h.deliverable).toBe('A quickstart page as Markdown text.')
})

it('a released PRD records the full handoff, pinned to the exact document version', async () => {
  writeFileSync(join(dir, 'prd.md'), PRD)
  await cmdIntake(['prd.md', '--outcome', 'Docs ship', '--owner', 'mike', '--dispatch'])
  const [t] = tasks()
  expect(t!.state).toBe('tasked')
  expect(t!.acceptanceCriteria.map((c) => c.id)).toEqual(['PRD-1', 'PRD-2', 'PRD-3'])
  expect(t!.scope['notes']).toBe('Documentation only. No code changes.')
  expect(t!.deliverable).toBe('A quickstart page as Markdown text.')
  const ref = t!.context[0]!
  expect(ref).toMatch(VERSIONED_DOC_RE)
  const copy = ref.replace(/^doc:/, '').replace(/@sha256:.*$/, '')
  expect(ref.endsWith(createHash('sha256').update(readFileSync(copy)).digest('hex'))).toBe(true)
})

it('flags add criteria, scope and deliverable when the PRD has none', async () => {
  writeFileSync(join(dir, 'idea.md'), '# Idea\n\nJust an idea.\n')
  await cmdIntake([
    'idea.md', '--outcome', 'O', '--owner', 'mike', '--criterion', 'A page exists', '--scope', 'Docs only',
    '--deliverable', 'Markdown text', '--dispatch',
  ])
  const [t] = tasks()
  expect(t!.state).toBe('tasked')
  expect(t!.acceptanceCriteria).toEqual([{ id: 'AC-1', text: 'A page exists', source: null }])
})

it('refuses to dispatch a PRD without acceptance criteria, naming the gap', async () => {
  writeFileSync(join(dir, 'prd.md'), '# Launch\n\n## Scope\n\nDocs.\n')
  await expect(cmdIntake(['prd.md', '--outcome', 'O', '--owner', 'mike', '--dispatch'])).rejects.toThrow(CliError)
  await expect(cmdIntake(['prd.md', '--outcome', 'O', '--owner', 'mike', '--dispatch'])).rejects.toThrow(/no acceptance criteria/)
  expect(tasks()).toHaveLength(0)
})

it('without --dispatch an incomplete PRD parks in intake with its gaps', async () => {
  writeFileSync(join(dir, 'prd.md'), '# Launch\n')
  await cmdIntake(['prd.md', '--outcome', 'O', '--owner', 'mike'])
  const [t] = tasks()
  expect(t!.state).toBe('intake')
  expect(t!.acceptanceCriteria).toEqual([])
})

it('refuses to dispatch when the only criterion is blank', async () => {
  writeFileSync(join(dir, 'prd.md'), '# Launch\n\n## Scope\n\nDocs.\n')
  await expect(cmdIntake(['prd.md', '--outcome', 'O', '--owner', 'mike', '--criterion', '   ', '--dispatch'])).rejects.toThrow(/no acceptance criteria/)
  writeFileSync(join(dir, 'blank.md'), '# Launch\n\n## Scope\n\nDocs.\n\n## Acceptance criteria\n\n-    \n')
  await expect(cmdIntake(['blank.md', '--outcome', 'O', '--owner', 'mike', '--dispatch'])).rejects.toThrow(/no acceptance criteria/)
})
