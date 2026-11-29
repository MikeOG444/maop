import { describe, expect, it } from 'vitest'
import { CliError } from '../src/args.ts'
import { extractH1 } from '../src/commands/intake.ts'
import { cutoffIso, parseOlderThan } from '../src/commands/purge.ts'
import { parseSince } from '../src/commands/report.ts'

describe('extractH1', () => {
  it('finds the first unindented H1', () => {
    expect(extractH1('# Payments PRD\n\nbody')).toBe('Payments PRD')
  })

  it('skips "# " lines inside ``` fences', () => {
    const text = ['```bash', '# this is a comment, not a title', '```', '# Real Title'].join('\n')
    expect(extractH1(text)).toBe('Real Title')
  })

  it('skips indented "# " lines (tested before trimming)', () => {
    const text = ['    # indented code comment', '# Actual Heading'].join('\n')
    expect(extractH1(text)).toBe('Actual Heading')
  })

  it('returns undefined when the only "# " lines are fenced or indented', () => {
    const text = ['```', '# fenced', '```', '  # indented'].join('\n')
    expect(extractH1(text)).toBeUndefined()
  })
})

describe('parseOlderThan / parseSince', () => {
  it('parses d/h/m for --older-than', () => {
    expect(parseOlderThan('2d')).toBe(2 * 86_400_000)
    expect(parseOlderThan('3h')).toBe(3 * 3_600_000)
    expect(parseOlderThan('15m')).toBe(15 * 60_000)
  })

  it('rejects malformed --older-than values with CliError', () => {
    expect(() => parseOlderThan('2w')).toThrow(CliError)
  })

  it('parses d/h for --since and rejects minutes', () => {
    expect(parseSince('7d')).toBe(7 * 86_400_000)
    expect(parseSince('12h')).toBe(12 * 3_600_000)
    expect(() => parseSince('5m')).toThrow(CliError)
  })
})

describe('cutoffIso', () => {
  it('returns an ISO cutoff for a sane window', () => {
    expect(() => new Date(cutoffIso(86_400_000, '--older-than')).toISOString()).not.toThrow()
  })

  it('throws CliError naming the flag for a cutoff beyond the Date range, not a RangeError', () => {
    const huge = parseOlderThan('999999999999d')
    expect(() => cutoffIso(huge, '--older-than')).toThrow(CliError)
    expect(() => cutoffIso(huge, '--older-than')).toThrow(/--older-than/)
    expect(() => cutoffIso(huge, '--since')).toThrow(/--since/)
  })
})
