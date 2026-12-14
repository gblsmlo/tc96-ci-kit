#!/usr/bin/env bun
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type CliIo,
  DEFAULT_BASE,
  gitChangedFiles,
  main as affectedMain,
  readConfigFile,
  repositoryRoot,
  spawnRun,
} from './cli'
import {
  CONFIG_PATH,
  groupOf,
  matchOnDemand,
  parseConfig,
  type Plan,
  type PlanConfig,
  planJobs,
  selectionRules,
  unitGroupNames,
} from './plan'
import { readWorkspaces, selectWorkspaces, testCommand, testedWorkspaces } from './select'

/**
 * The CI entry, the same on a dev machine and on GitHub Actions:
 *   tc96-ci plan  [--base <ref>] [--event <name>] [--draft true|false] [--ci-label true|false] [--skip-label true|false] [--config <path>] [--github-output]
 *   tc96-ci unit  --scope all|affected|none [--group <name>] [--base <ref>] [--config <path>]
 *   tc96-ci local [--base <ref>] [--config <path>]
 *   tc96-ci match --job <name> [--base <ref>] [--event <name>] [--config <path>] [--github-output]
 * `plan` prints which jobs a change runs, the unit scope and the unit groups (`--github-output` writes them as the
 * `jobs`, `scope` and `unit_groups` step outputs); `unit` runs the unit tests of a scope, or with `--group` only those
 * of one unit group of the config; `local` runs, in order, every job the plan of the current change selects, unit once
 * per planned group, so a workflow can be proven before it is pushed. `match` decides whether an on-demand job of the
 * config (`onDemand`) runs: always on a manual run, on a pull request only when a changed file matches its globs
 * (`--github-output` writes `run` and `reason`). The config is `.github/ci/plan.json` unless `--config` names another.
 */
export const CI_USAGE = [
  'Usage: tc96-ci plan [--base <ref>] [--event <name>] [--draft true|false] [--ci-label true|false] [--skip-label true|false] [--config <path>] [--github-output]',
  '       tc96-ci unit --scope all|affected|none [--group <name>] [--base <ref>] [--config <path>]',
  '       tc96-ci local [--base <ref>] [--config <path>]',
  '       tc96-ci match --job <name> [--base <ref>] [--event <name>] [--config <path>] [--github-output]',
].join('\n')

/** Every workspace's tests, one workspace at a time as the root `test` script runs them. */
export const ALL_TESTS = ['bun', 'run', '--sequential', '--no-exit-on-error', '--filter', '*', 'test']

export type CiIo = CliIo & {
  /** The names of the root package.json scripts. */
  scripts: (root: string) => Promise<string[]>
  /** The file GitHub Actions reads step outputs from (`GITHUB_OUTPUT`), when the run is on Actions. */
  githubOutput: string | undefined
  appendOutput: (path: string, text: string) => Promise<void>
}

type Args = {
  base: string
  event: string
  draft: boolean
  ciLabel: boolean
  skipLabel: boolean
  scope?: string
  group?: string
  job?: string
  config: string
  githubOutput: boolean
}

const VALUE_FLAGS = [
  '--base',
  '--event',
  '--draft',
  '--ci-label',
  '--skip-label',
  '--scope',
  '--group',
  '--job',
  '--config',
] as const

const parseArgs = (args: string[]): Args | string => {
  const parsed: Args = {
    base: DEFAULT_BASE,
    event: 'pull_request',
    draft: false,
    ciLabel: true,
    skipLabel: false,
    config: CONFIG_PATH,
    githubOutput: false,
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--github-output') {
      parsed.githubOutput = true
      continue
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(arg)) return `unknown argument: ${arg}`
    const value = args[++i]
    if (value === undefined || value.startsWith('--')) return `${arg} needs a value`
    if (arg === '--base') parsed.base = value
    else if (arg === '--event') parsed.event = value
    else if (arg === '--scope') parsed.scope = value
    else if (arg === '--group') parsed.group = value
    else if (arg === '--job') parsed.job = value
    else if (arg === '--config') parsed.config = value
    else if (value !== 'true' && value !== 'false') return `${arg} takes true or false`
    else if (arg === '--draft') parsed.draft = value === 'true'
    else if (arg === '--skip-label') parsed.skipLabel = value === 'true'
    else parsed.ciLabel = value === 'true'
  }
  return parsed
}

const readPlanConfig = async (io: CiIo): Promise<PlanConfig | number> => {
  const path = io.configPath ?? CONFIG_PATH
  const raw = await io.readConfig(io.root, path)
  const config = raw === undefined ? 'the file does not exist' : parseConfig(raw)
  if (typeof config !== 'string') return config
  io.error(`${path}: ${config}`)
  return 1
}

const computePlan = async (args: Args, io: CiIo): Promise<Plan | number> => {
  const config = await readPlanConfig(io)
  if (typeof config === 'number') return config
  const files = await io.changedFiles(args.base, io.root)
  if (!Array.isArray(files)) {
    io.error(`cannot list the change against ${args.base}: ${files.error}`)
    return 2
  }
  return planJobs(
    { files, event: args.event, draft: args.draft, ciLabel: args.ciLabel, skipLabel: args.skipLabel },
    await io.workspaces(io.root),
    config,
  )
}

const plan = async (args: Args, io: CiIo): Promise<number> => {
  const result = await computePlan(args, io)
  if (typeof result === 'number') return result
  io.log(JSON.stringify(result))
  if (!args.githubOutput) return 0
  return writeOutputs(io, {
    jobs: JSON.stringify(result.jobs),
    scope: result.scope,
    unit_groups: JSON.stringify(result.unitGroups),
  })
}

/** The tests of one unit group within the scope: for `affected`, the affected selection intersected with the group. */
const unitGroup = async (args: Args, group: string, io: CiIo): Promise<number> => {
  const config = await readPlanConfig(io)
  if (typeof config === 'number') return config
  const groups = unitGroupNames(config)
  if (!groups.includes(group)) {
    io.error(`unknown unit group: ${group} (groups: ${groups.join(', ')})`)
    return 1
  }
  if (args.scope === 'none') {
    io.log('no unit test for this change')
    return 0
  }
  const workspaces = await io.workspaces(io.root)
  let tested = workspaces.map(({ name }) => name)
  if (args.scope === 'affected') {
    const files = await io.changedFiles(args.base, io.root)
    if (!Array.isArray(files)) {
      io.error(`cannot list the change against ${args.base}: ${files.error}`)
      return 2
    }
    tested = testedWorkspaces(selectWorkspaces(files, workspaces, selectionRules(config)), workspaces)
  }
  const members = tested.filter((name) => groupOf(name, config) === group).sort()
  const command = testCommand({ all: false, withDependents: [], alone: members })
  if (!command) {
    io.log(`unit group ${group}: nothing to test (scope ${args.scope})`)
    return 0
  }
  io.log(`unit group ${group} (scope ${args.scope}): ${members.join(', ')}`)
  return io.run(command, io.root)
}

const unit = async (args: Args, io: CiIo): Promise<number> => {
  if (args.scope !== 'all' && args.scope !== 'affected' && args.scope !== 'none') {
    io.error('unit needs --scope all, affected or none')
    return 1
  }
  if (args.group !== undefined) return unitGroup(args, args.group, io)
  // Not the root `test` script: without `--no-exit-on-error` its first failing workspace hides the failures of the rest.
  if (args.scope === 'all') return io.run(ALL_TESTS, io.root)
  if (args.scope === 'affected') return affectedMain(['--base', args.base], io)
  io.log('no unit test for this change')
  return 0
}

const local = async (args: Args, io: CiIo): Promise<number> => {
  const result = await computePlan(args, io)
  if (typeof result === 'number') return result
  io.log(
    `plan: ${result.jobs.join(', ')} (unit ${result.scope}, groups ${result.unitGroups.join(', ') || 'none'}; ${result.reason})`,
  )
  const outcomes: string[] = []
  const scripts = await io.scripts(io.root)
  let exitCode = 0
  for (const job of result.jobs) {
    // A job that needs a service the dev machine may not run has its steps only in the workflow.
    if (!scripts.includes(`ci:${job}`)) {
      outcomes.push(`${job}: skipped (no ci:${job} script; it runs on GitHub Actions or under act)`)
      continue
    }
    const steps: [string, string[]][] =
      job === 'unit'
        ? result.unitGroups.map((group) => [
            `unit ${group}`,
            ['bun', 'run', 'ci:unit', '--scope', result.scope, '--base', args.base, '--group', group],
          ])
        : [[job, ['bun', 'run', `ci:${job}`]]]
    for (const [name, command] of steps) {
      const code = await io.run(command, io.root)
      outcomes.push(`${name}: ${code === 0 ? 'passed' : `failed (exit ${code})`}`)
      if (exitCode === 0) exitCode = code
    }
  }
  for (const line of outcomes) io.log(line)
  return exitCode
}

const match = async (args: Args, io: CiIo): Promise<number> => {
  if (args.job === undefined) {
    io.error('match needs --job <name>')
    return 1
  }
  const config = await readPlanConfig(io)
  if (typeof config === 'number') return config
  // A manual run always runs the job, so it does not depend on git knowing the base.
  let files: string[] = []
  if (args.event === 'pull_request') {
    const changed = await io.changedFiles(args.base, io.root)
    if (!Array.isArray(changed)) {
      io.error(`cannot list the change against ${args.base}: ${changed.error}`)
      return 2
    }
    files = changed
  }
  const result = matchOnDemand({ job: args.job, files, event: args.event }, config)
  if (typeof result === 'string') {
    io.error(result)
    return 1
  }
  io.log(JSON.stringify(result))
  if (!args.githubOutput) return 0
  return writeOutputs(io, { run: result.run, reason: result.reason })
}

const writeOutputs = async (io: CiIo, outputs: Record<string, string | number | boolean>): Promise<number> => {
  if (!io.githubOutput) {
    io.error('--github-output needs GITHUB_OUTPUT, which only GitHub Actions sets')
    return 1
  }
  if (Object.values(outputs).some((value) => /[\r\n]/.test(String(value)))) {
    io.error('a step output cannot hold a line break')
    return 1
  }
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')
  await io.appendOutput(io.githubOutput, text)
  return 0
}

const COMMANDS = { plan, unit, local, match } as const

/** Exit codes: the jobs' own; 1 for bad arguments or a bad config; 2 when git cannot list the change. */
export const ciMain = async (args: string[], io: CiIo): Promise<number> => {
  const [name, ...rest] = args
  const command = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name as keyof typeof COMMANDS] : null
  const parsed = parseArgs(rest)
  if (!command || typeof parsed === 'string') {
    if (typeof parsed === 'string') io.error(parsed)
    io.error(CI_USAGE)
    return 1
  }
  return command(parsed, { ...io, configPath: parsed.config })
}

if (import.meta.main)
  process.exit(
    await ciMain(Bun.argv.slice(2), {
      root: repositoryRoot(),
      log: console.log,
      error: console.error,
      run: spawnRun,
      changedFiles: gitChangedFiles,
      workspaces: readWorkspaces,
      readConfig: readConfigFile,
      scripts: async (root) => Object.keys((await Bun.file(join(root, 'package.json')).json()).scripts ?? {}),
      githubOutput: process.env.GITHUB_OUTPUT,
      appendOutput: appendFile,
    }),
  )
