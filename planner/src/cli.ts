#!/usr/bin/env bun
import { join } from 'node:path'
import { CONFIG_PATH, parseConfig, selectionRules } from './plan'
import {
  readWorkspaces,
  type SelectionRules,
  selectWorkspaces,
  testCommand,
  testCommandFor,
  testedWorkspaces,
  type Workspace,
} from './select'

/**
 * The local "test what my branch affects" command, run from anywhere inside the repository:
 *   tc96-affected [--base <ref>] [--exclude <workspace>]... [--dry-run]
 * It tests only the workspaces a change touches, their dependents, and the workspaces whose tests read the change. The
 * change is `git diff <base>...HEAD` plus the staged, unstaged and untracked files. The selection rules come from the
 * config file (`.github/ci/plan.json`), or their defaults when the file is absent. It is a fast check for the edit
 * loop; the gate is still CI, which runs every test. `--exclude` drops a workspace from the selection, for a slow one
 * left to CI. With it the command lists the tested workspaces one `--filter <name>` each instead of `--filter
 * '...<name>'`, because `...` would pull an excluded dependent back in.
 */

export const USAGE = 'Usage: tc96-affected [--base <ref>] [--exclude <workspace>]... [--dry-run]'
export const DEFAULT_BASE = 'main'

export type Run = (command: string[], cwd: string) => Promise<number>

/** The files a change touches against `base`, or the reason git could not list them. */
export type ChangedFiles = (base: string, cwd: string) => Promise<string[] | { error: string }>

export type CliIo = {
  root: string
  log: (line: string) => void
  error: (line: string) => void
  run: Run
  changedFiles: ChangedFiles
  workspaces: (root: string) => Promise<Workspace[]>
  /** The parsed JSON of the config file at `path` under `root`, or `undefined` when the file does not exist. */
  readConfig: (root: string, path: string) => Promise<unknown>
  /** Where the config file is, relative to the root; `CONFIG_PATH` when absent. */
  configPath?: string
}

const parseArgs = (args: string[]): { base: string; dryRun: boolean; exclude: string[] } | string => {
  let base = DEFAULT_BASE
  let dryRun = false
  const exclude: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--base') {
      const value = args[++i]
      if (value === undefined || value.startsWith('--')) return '--base needs a value'
      base = value
    } else if (arg === '--exclude') {
      const value = args[++i]
      if (value === undefined || value.startsWith('--')) return '--exclude needs a value'
      exclude.push(value)
    } else return `unknown argument: ${arg}`
  }
  return { base, dryRun, exclude: [...new Set(exclude)] }
}

const loadRules = async (io: CliIo): Promise<SelectionRules | string> => {
  const path = io.configPath ?? CONFIG_PATH
  const raw = await io.readConfig(io.root, path)
  const config = raw === undefined ? { jobs: {} } : parseConfig(raw)
  return typeof config === 'string' ? `${path}: ${config}` : selectionRules(config)
}

/** Exit codes: the test command's own; 0 when nothing changed; 1 for bad arguments or config; 2 when git cannot list the change or an excluded workspace does not exist. */
export const main = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs(args)
  if (typeof parsed === 'string') {
    io.error(parsed)
    io.error(USAGE)
    return 1
  }
  const rules = await loadRules(io)
  if (typeof rules === 'string') {
    io.error(rules)
    return 1
  }
  const workspaces = await io.workspaces(io.root)
  const unknown = parsed.exclude.filter((name) => !workspaces.some((workspace) => workspace.name === name))
  if (unknown.length > 0) {
    io.error(`unknown workspace to exclude: ${unknown.join(', ')}`)
    io.error(`valid names: ${workspaces.map(({ name }) => name).sort().join(', ')}`)
    return 2
  }
  const files = await io.changedFiles(parsed.base, io.root)
  if (!Array.isArray(files)) {
    io.error(`cannot list the change against ${parsed.base}: ${files.error}`)
    return 2
  }
  const selection = selectWorkspaces(files, workspaces, rules)
  io.log(
    `base ${parsed.base}: ${files.length} changed file(s), ${selection.all ? 'a file outside every workspace, so all of them' : `touched ${selection.withDependents.join(', ') || 'none'}; readers ${selection.alone.join(', ') || 'none'}`}`,
  )
  const command =
    parsed.exclude.length === 0
      ? testCommand(selection)
      : testCommandFor(testedWorkspaces(selection, workspaces).filter((name) => !parsed.exclude.includes(name)))
  if (parsed.exclude.length > 0) io.log(`excluding ${parsed.exclude.join(', ')} (left to CI)`)
  if (!command) {
    io.log('nothing to test')
    return 0
  }
  io.log(command.join(' '))
  return parsed.dryRun ? 0 : io.run(command, io.root)
}

const lines = (text: string) => text.split('\n').filter(Boolean)

/** `git diff <base>...HEAD`, then the working tree against `HEAD`, then the untracked files git does not ignore. */
export const gitChangedFiles: ChangedFiles = async (base, cwd) => {
  const commands = [
    ['git', 'diff', '--name-only', `${base}...HEAD`],
    ['git', 'diff', '--name-only', 'HEAD'],
    ['git', 'ls-files', '--others', '--exclude-standard'],
  ]
  const files = new Set<string>()
  for (const command of commands) {
    const proc = Bun.spawnSync(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
    if (proc.exitCode !== 0) return { error: proc.stderr.toString().trim() || `${command.join(' ')} failed` }
    for (const file of lines(proc.stdout.toString())) files.add(file)
  }
  return [...files].sort()
}

/**
 * The top level of the git repository that contains `cwd`, or `cwd` itself outside one. The kit runs from a
 * dependency folder or an action path, so the root cannot be found relative to this file.
 */
export const repositoryRoot = (cwd: string = process.cwd()): string => {
  const proc = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], { cwd, stdout: 'pipe', stderr: 'pipe' })
  const top = proc.exitCode === 0 ? proc.stdout.toString().trim() : ''
  return top === '' ? cwd : top
}

export const readConfigFile: CliIo['readConfig'] = async (root, path) => {
  const file = Bun.file(join(root, path))
  return (await file.exists()) ? file.json() : undefined
}

export const spawnRun: Run = async (command, cwd) =>
  Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' }).exited

if (import.meta.main)
  process.exit(
    await main(Bun.argv.slice(2), {
      root: repositoryRoot(),
      log: console.log,
      error: console.error,
      run: spawnRun,
      changedFiles: gitChangedFiles,
      workspaces: readWorkspaces,
      readConfig: readConfigFile,
    }),
  )
