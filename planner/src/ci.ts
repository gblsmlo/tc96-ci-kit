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
import { changedSince, type GhResult, LAYER_FLAGS, type LayerIo, mainHealth, release } from './layers'
import { writeOutputs } from './outputs'
import { readWorkspaces, selectWorkspaces, testCommand, testCommandWith, testedWorkspaces } from './select'

/**
 * The CI entry, the same on a dev machine and on GitHub Actions:
 *   tc96-ci plan  [--base <ref>] [--event <name>] [--draft true|false] [--ci-label true|false] [--skip-label true|false] [--config <path>] [--github-output]
 *   tc96-ci unit  --scope all|affected|none [--group <name> [--shard <K/N>]] [--base <ref>] [--config <path>]
 *   tc96-ci timings --group <name> [--config <path>]
 *   tc96-ci local [--base <ref>] [--config <path>]
 *   tc96-ci match --job <name> [--base <ref>] [--event <name>] [--config <path>] [--github-output]
 *   tc96-ci changed-since --workflow <file> --branch <name> --sha <sha> [--github-output]
 *   tc96-ci main-health --result success|failure|cancelled|skipped --label <name> [--run-url <url>]
 *   tc96-ci release [--version-file <path>] [--tag-prefix <p>] [--check <name>] [--sha <sha>] [--publish <command>] [--github-output]
 * `plan` prints which jobs a change runs, the unit scope and the unit groups (`--github-output` writes them as the
 * `jobs`, `scope`, `unit_groups` and `unit_matrix` step outputs); `unit` runs the unit tests of a scope, or with
 * `--group` only those of one unit group of the config, and with `--shard K/N` only shard K of the N the config's
 * `shards` gives that group; `timings` runs a sharded group's tests and has Bun write the group's timings file; `local` runs, in order, every job the plan of the current change selects, unit once
 * per planned group, so a workflow can be proven before it is pushed. `match` decides whether an on-demand job of the
 * config (`onDemand`) runs: always on a manual run, on a pull request only when a changed file matches its globs
 * (`--github-output` writes `run` and `reason`). `changed-since` says whether the branch moved since the last green run
 * of a workflow (a nightly's cost guard); `main-health` keeps one tracking issue open while the default branch is red;
 * `release` tags and releases a version bump on a commit whose check is green. Those three call `gh`. The config is `.github/ci/plan.json` unless `--config` names another.
 */
export const CI_USAGE = [
  'Usage: tc96-ci plan [--base <ref>] [--event <name>] [--draft true|false] [--ci-label true|false] [--skip-label true|false] [--config <path>] [--github-output]',
  '       tc96-ci unit --scope all|affected|none [--group <name> [--shard <K/N>]] [--base <ref>] [--config <path>]',
  '       tc96-ci timings --group <name> [--config <path>]',
  '       tc96-ci local [--base <ref>] [--config <path>]',
  '       tc96-ci match --job <name> [--base <ref>] [--event <name>] [--config <path>] [--github-output]',
  '       tc96-ci changed-since --workflow <file> --branch <name> --sha <sha> [--github-output]',
  '       tc96-ci main-health --result success|failure|cancelled|skipped --label <name> [--run-url <url>]',
  '       tc96-ci release [--version-file <path>] [--tag-prefix <p>] [--check <name>] [--sha <sha>] [--publish <command>] [--github-output]',
].join('\n')

/** Every workspace's tests, one workspace at a time as the root `test` script runs them. */
export const ALL_TESTS = ['bun', 'run', '--sequential', '--no-exit-on-error', '--filter', '*', 'test']

export type CiIo = CliIo &
  LayerIo & {
    /** The names of the root package.json scripts. */
    scripts: (root: string) => Promise<string[]>
    exists: (path: string) => Promise<boolean>
  }

type Args = {
  base: string
  event: string
  draft: boolean
  ciLabel: boolean
  skipLabel: boolean
  scope?: string
  group?: string
  shard?: string
  job?: string
  config: string
  githubOutput: boolean
  layer: Record<string, string>
}

const VALUE_FLAGS = [
  '--base',
  '--event',
  '--draft',
  '--ci-label',
  '--skip-label',
  '--scope',
  '--group',
  '--shard',
  '--job',
  '--config',
  ...LAYER_FLAGS,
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
    layer: {},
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
    else if (arg === '--shard') parsed.shard = value
    else if (arg === '--job') parsed.job = value
    else if (arg === '--config') parsed.config = value
    else if ((LAYER_FLAGS as readonly string[]).includes(arg)) parsed.layer[arg.slice(2)] = value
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
    unit_matrix: JSON.stringify(result.unitMatrix),
  })
}

/** The tests of one unit group within the scope: for `affected`, the affected selection intersected with the group. */
const unitGroup = async (
  args: Args,
  group: string,
  io: CiIo,
  config: PlanConfig,
  flags: string[] = [],
): Promise<number> => {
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
  const command =
    flags.length > 0
      ? members.length > 0 && testCommandWith(members, flags)
      : testCommand({ all: false, withDependents: [], alone: members })
  if (!command) {
    io.log(`unit group ${group}: nothing to test (scope ${args.scope})`)
    return 0
  }
  io.log(`unit group ${group} (scope ${args.scope}): ${members.join(', ')}`)
  return io.run(command, io.root)
}

const knownGroup = (group: string, config: PlanConfig, io: CiIo): boolean => {
  const groups = unitGroupNames(config)
  if (groups.includes(group)) return true
  io.error(`unknown unit group: ${group} (groups: ${groups.join(', ')})`)
  return false
}

const timingsFile = (group: string, config: PlanConfig, io: CiIo): string | undefined => {
  const path = config.timings?.[group]
  return path === undefined ? undefined : join(io.root, path)
}

/** The flags of one shard of a group, checked against the config's `shards`, with its timings file when it has one. */
const shardFlags = async (shard: string, group: string, config: PlanConfig, io: CiIo): Promise<string[] | number> => {
  const count = config.shards?.[group]
  if (count === undefined) {
    io.error(`unit group ${group} has no "shards" in the config`)
    return 1
  }
  const [, k, n] = /^(\d+)\/(\d+)$/.exec(shard) ?? []
  if (k === undefined || n === undefined || Number(n) !== count || Number(k) < 1 || Number(k) > count) {
    io.error(`--shard must be K/${count} with K from 1 to ${count} (got ${shard})`)
    return 1
  }
  const flags = [`--shard=${shard}`]
  const timings = timingsFile(group, config, io)
  if (timings === undefined) return flags
  if (await io.exists(timings)) return [...flags, `--timings=${timings}`]
  io.error(`warning: ${timings} does not exist; the shards split by file count`)
  return flags
}

const unit = async (args: Args, io: CiIo): Promise<number> => {
  if (args.scope !== 'all' && args.scope !== 'affected' && args.scope !== 'none') {
    io.error('unit needs --scope all, affected or none')
    return 1
  }
  if (args.shard !== undefined && args.group === undefined) {
    io.error('--shard needs --group')
    return 1
  }
  if (args.group !== undefined) {
    const config = await readPlanConfig(io)
    if (typeof config === 'number') return config
    if (!knownGroup(args.group, config, io)) return 1
    if (args.shard === undefined) return unitGroup(args, args.group, io, config)
    const flags = await shardFlags(args.shard, args.group, config, io)
    return typeof flags === 'number' ? flags : unitGroup(args, args.group, io, config, flags)
  }
  // Not the root `test` script: without `--no-exit-on-error` its first failing workspace hides the failures of the rest.
  if (args.scope === 'all') return io.run(ALL_TESTS, io.root)
  if (args.scope === 'affected') return affectedMain(['--base', args.base], io)
  io.log('no unit test for this change')
  return 0
}

const timings = async (args: Args, io: CiIo): Promise<number> => {
  if (args.group === undefined) {
    io.error('timings needs --group <name>')
    return 1
  }
  const config = await readPlanConfig(io)
  if (typeof config === 'number') return config
  if (!knownGroup(args.group, config, io)) return 1
  const file = timingsFile(args.group, config, io)
  if (file === undefined) {
    io.error(`unit group ${args.group} has no "timings" path in the config`)
    return 1
  }
  return unitGroup({ ...args, scope: 'all' }, args.group, io, config, [`--timings=${file}`, '--update-timings'])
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

const changedSinceCommand = (args: Args, io: CiIo) => changedSince({ values: args.layer, githubOutput: args.githubOutput }, io)
const mainHealthCommand = (args: Args, io: CiIo) => mainHealth({ values: args.layer, githubOutput: args.githubOutput }, io)
const releaseCommand = (args: Args, io: CiIo) => release({ values: args.layer, githubOutput: args.githubOutput }, io)

const COMMANDS = {
  plan,
  unit,
  timings,
  local,
  match,
  'changed-since': changedSinceCommand,
  'main-health': mainHealthCommand,
  release: releaseCommand,
} as const

export const spawnGh = async (args: string[]): Promise<GhResult> => {
  try {
    const child = Bun.spawn(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { ok: code === 0, stdout, stderr: stderr.trim() }
  } catch (error) {
    return { ok: false, stdout: '', stderr: `cannot run gh: ${(error as Error).message}` }
  }
}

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
      gh: spawnGh,
      env: process.env,
      exists: (path) => Bun.file(path).exists(),
    }),
  )
