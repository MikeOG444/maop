import type { Usage, WorkerOutcome } from '@maop/core'
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { parseOutcome } from '../outcome.ts'
import type { RunContext, Runner, RunResult } from './types.ts'
import { hasOnPath } from './util.ts'

function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v
  }
  return out
}

/**
 * Runs the assignment with Claude Code headless via the Agent SDK. The SDK is
 * imported dynamically so the mock runner works in environments where it is
 * not installed.
 */
export class ClaudeRunner implements Runner {
  readonly kind = 'claude'

  async available(): Promise<boolean> {
    try {
      await import('@anthropic-ai/claude-agent-sdk')
    } catch {
      return false
    }
    return Boolean(process.env.ANTHROPIC_API_KEY) || hasOnPath('claude')
  }

  async run(ctx: RunContext): Promise<RunResult> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    const role = ctx.role.config

    const abortController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      abortController.abort(new Error(`runner timeout after ${ctx.timeoutMs}ms`))
    }, ctx.timeoutMs)
    const onAbort = () => abortController.abort(ctx.signal.reason)
    if (ctx.signal.aborted) onAbort()
    else ctx.signal.addEventListener('abort', onAbort, { once: true })

    let sessionId: string | undefined
    try {
      const q = sdk.query({
        prompt: ctx.prompt,
        options: {
          cwd: ctx.workspaceDir,
          model: role.model,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: ctx.systemPromptAppend },
          allowedTools: role.tools.allowed.length ? role.tools.allowed : undefined,
          disallowedTools: role.tools.disallowed.length ? role.tools.disallowed : undefined,
          permissionMode: role.permissionMode as PermissionMode,
          maxTurns: role.maxTurns,
          maxBudgetUsd: role.maxBudgetUsd,
          settingSources: [],
          env: { ...process.env },
          abortController,
        },
      })

      for await (const message of q) {
        if (message.type === 'system' && message.subtype === 'init') {
          sessionId = message.session_id
          if (sessionId) ctx.onSession?.(sessionId)
        } else if (message.type === 'result') {
          sessionId = message.session_id ?? sessionId
          let outcome: WorkerOutcome
          let finalText: string | undefined
          if (message.subtype === 'success') {
            finalText = message.result
            outcome = parseOutcome(finalText, ctx.workspaceDir).outcome
          } else {
            // error_max_turns / error_max_budget_usd / error_during_execution:
            // a plain failure — the store's retry/backoff handles it.
            const errs = 'errors' in message && message.errors.length ? ` — ${message.errors.join('; ')}` : ''
            outcome = { status: 'failed', notes: `runner ended early: ${message.subtype}${errs}` }
          }
          // Merge usage: the agent's own outcome fields stand, but the runner
          // knows the authoritative cost/turn/session numbers for usage.
          const runnerUsage: Usage = defined({
            inputTokens: message.usage?.input_tokens,
            outputTokens: message.usage?.output_tokens,
            costUsd: message.total_cost_usd,
            numTurns: message.num_turns,
            sessionId,
            model: role.model,
            runner: 'claude',
          })
          outcome.usage = { ...(outcome.usage ?? {}), ...runnerUsage }
          return { outcome, sessionId, finalText }
        }
      }

      return { outcome: { status: 'failed', notes: 'runner stream ended without a result message' }, sessionId }
    } catch (err) {
      if (timedOut) {
        return {
          outcome: {
            status: 'failed',
            notes: `timeout after ${ctx.timeoutMs}ms`,
            usage: defined({ sessionId, model: role.model, runner: 'claude' }),
          },
          sessionId,
        }
      }
      throw err
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }
}
