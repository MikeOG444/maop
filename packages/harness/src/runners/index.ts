import { ClaudeRunner } from './claude.ts'
import { HerderRunner } from './herder.ts'
import { MockRunner } from './mock.ts'
import type { Runner } from './types.ts'

export type { RunContext, RunResult, Runner } from './types.ts'
export { MockRunner } from './mock.ts'
export { ClaudeRunner } from './claude.ts'
export { HerderRunner } from './herder.ts'

export const RUNNER_KINDS = ['mock', 'claude', 'herder'] as const
export type RunnerKind = (typeof RUNNER_KINDS)[number]

export function createRunner(kind: RunnerKind): Runner {
  switch (kind) {
    case 'mock':
      return new MockRunner()
    case 'claude':
      return new ClaudeRunner()
    case 'herder':
      return new HerderRunner()
  }
}
