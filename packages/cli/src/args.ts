/**
 * Tiny hand-rolled argument parser for the maop CLI.
 * Supports: --flag value, --flag=value, boolean switches, repeatable list
 * flags, positionals, `--` to end flag parsing, and -h/--help anywhere.
 */

export class CliError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

export type FlagType = 'string' | 'boolean' | 'number' | 'list'
export type FlagSpecs = Record<string, FlagType>
export type FlagValue = string | boolean | number | string[]

export interface Args {
  positionals: string[]
  helpRequested: boolean
  has(name: string): boolean
  str(name: string): string | undefined
  require(name: string): string
  bool(name: string): boolean
  num(name: string): number | undefined
  int(name: string): number | undefined
  list(name: string): string[]
}

export function parseArgs(argv: string[], specs: FlagSpecs, context: string): Args {
  const values = new Map<string, FlagValue>()
  const positionals: string[] = []
  let helpRequested = false
  let onlyPositionals = false

  let i = 0
  while (i < argv.length) {
    const tok = argv[i]!
    i += 1
    if (onlyPositionals) {
      positionals.push(tok)
      continue
    }
    if (tok === '-h' || tok === '--help') {
      helpRequested = true
      continue
    }
    if (tok === '--') {
      onlyPositionals = true
      continue
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok)
      continue
    }

    const eq = tok.indexOf('=')
    const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2)
    const inline = eq >= 0 ? tok.slice(eq + 1) : undefined
    const type = specs[name]
    if (!type) {
      throw new CliError(`unknown flag --${name} for 'maop ${context}' (try 'maop ${context} --help')`)
    }

    if (type === 'boolean') {
      values.set(name, inline === undefined ? true : inline !== 'false')
      continue
    }

    let raw = inline
    if (raw === undefined) {
      if (i >= argv.length) throw new CliError(`flag --${name} needs a value`)
      raw = argv[i]!
      i += 1
    }

    if (type === 'number') {
      const n = Number(raw)
      if (!Number.isFinite(n)) throw new CliError(`flag --${name} expects a number, got '${raw}'`)
      values.set(name, n)
    } else if (type === 'list') {
      const prev = (values.get(name) as string[] | undefined) ?? []
      prev.push(raw)
      values.set(name, prev)
    } else {
      values.set(name, raw)
    }
  }

  return {
    positionals,
    helpRequested,
    has: (name) => values.has(name),
    str: (name) => {
      const v = values.get(name)
      return typeof v === 'string' ? v : undefined
    },
    require: (name) => {
      const v = values.get(name)
      if (typeof v !== 'string' || v === '') {
        throw new CliError(`'maop ${context}' requires --${name} (try 'maop ${context} --help')`)
      }
      return v
    },
    bool: (name) => values.get(name) === true,
    num: (name) => {
      const v = values.get(name)
      return typeof v === 'number' ? v : undefined
    },
    int: (name) => {
      const v = values.get(name)
      if (v === undefined) return undefined
      if (typeof v !== 'number' || !Number.isInteger(v)) {
        throw new CliError(`flag --${name} expects an integer`)
      }
      return v
    },
    list: (name) => {
      const v = values.get(name)
      return Array.isArray(v) ? v : []
    },
  }
}
