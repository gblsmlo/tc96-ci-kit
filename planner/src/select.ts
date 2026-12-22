import { Glob } from 'bun'
import { basename, join } from 'node:path'

/**
 * A workspace of the repository: its folder relative to the root, its npm name, and the workspaces it depends on in
 * any dependency field of its manifest.
 */
export type Workspace = { dir: string; name: string; dependencies?: string[] }

/**
 * What a change asks to test. `all` when a changed file sits outside every workspace and no rule maps it (a root
 * config, the lockfile): nothing ties that file to one workspace, so every workspace runs. Otherwise `withDependents`
 * lists the workspaces the change touches, tested with every workspace that depends on them, and `alone` the
 * workspaces whose tests read the change without depending on it, tested without their dependents.
 */
export type Selection = { all: true } | { all: false; withDependents: string[]; alone: string[] }

/**
 * The repository's own knowledge of what its tests read, from the config file.
 * - `documents`: paths outside every workspace that only people read, so a change to them alone tests nothing. A
 *   folder ends in `/`; a bare file name matches that file in any folder outside a workspace. A path `readers` names
 *   is read by a test, and that rule wins.
 * - `readers`: paths that a workspace's tests read without depending on the workspace that holds them, mapped to the
 *   workspaces whose tests read them. A folder ends in `/`.
 * - `repositoryWide`: workspaces whose tests read the files of every other workspace, with no dependency on them. A
 *   change in any workspace can break them, so they run, without their dependents, whenever a workspace changes.
 */
export type SelectionRules = { documents: string[]; readers: Record<string, string[]>; repositoryWide: string[] }

export const DEFAULT_DOCUMENTS = ['README.md', 'AGENTS.md', 'docs/']

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

/**
 * The workspaces the root `package.json` lists, read from each folder's own `package.json`. A repository without
 * `workspaces` has none, so every file outside `documents` runs everything.
 */
export const readWorkspaces = async (root: string): Promise<Workspace[]> => {
  const manifest = await Bun.file(join(root, 'package.json')).json()
  const found: { dir: string; name: string; dependencies: string[] }[] = []
  for (const pattern of (manifest.workspaces ?? []) as string[])
    for await (const path of new Glob(`${pattern}/package.json`).scan({ cwd: root, onlyFiles: true })) {
      const workspace = await Bun.file(join(root, path)).json()
      const dependencies = DEPENDENCY_FIELDS.flatMap((field) => Object.keys(workspace[field] ?? {}))
      found.push({ dir: path.slice(0, -'/package.json'.length), name: workspace.name, dependencies })
    }
  const names = new Set(found.map(({ name }) => name))
  return found
    .map(({ dir, name, dependencies }) => ({
      dir,
      name,
      dependencies: [...new Set(dependencies.filter((dependency) => names.has(dependency)))].sort(),
    }))
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

/** The workspace that owns a file: the one with the longest folder that contains it, or none. */
export const ownerOf = (file: string, workspaces: Workspace[]): Workspace | undefined =>
  workspaces.filter(({ dir }) => file.startsWith(`${dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0]

/** Whether `file` is `path`, or lies under it when `path` is a folder ending in `/`. */
export const covers = (path: string, file: string) => (path.endsWith('/') ? file.startsWith(path) : file === path)

const isDocument = (file: string, documents: string[]) =>
  documents.some((path) => (path.endsWith('/') ? file.startsWith(path) : basename(file) === path))

export const selectWorkspaces = (files: string[], workspaces: Workspace[], rules: SelectionRules): Selection => {
  const withDependents = new Set<string>()
  const alone = new Set<string>()
  for (const file of files) {
    const readers = Object.entries(rules.readers).flatMap(([path, names]) => (covers(path, file) ? names : []))
    for (const name of readers) alone.add(name)
    const owner = ownerOf(file, workspaces)
    if (owner) withDependents.add(owner.name)
    else if (readers.length === 0 && !isDocument(file, rules.documents)) return { all: true }
  }
  if (withDependents.size > 0) for (const name of rules.repositoryWide) alone.add(name)
  return {
    all: false,
    withDependents: [...withDependents].sort(),
    alone: [...alone].filter((name) => !withDependents.has(name)).sort(),
  }
}

/**
 * The names of the workspaces a selection tests: every workspace for `all`; otherwise each touched workspace with every
 * workspace that depends on it, directly or through another, as `--filter '...<name>'` resolves them, and the readers.
 */
export const testedWorkspaces = (selection: Selection, workspaces: Workspace[]): string[] => {
  if (selection.all) return workspaces.map(({ name }) => name).sort()
  const tested = new Set(selection.withDependents)
  const pending = [...selection.withDependents]
  while (pending.length > 0) {
    const name = pending.pop()!
    for (const workspace of workspaces)
      if (!tested.has(workspace.name) && workspace.dependencies?.includes(name)) {
        tested.add(workspace.name)
        pending.push(workspace.name)
      }
  }
  for (const name of selection.alone) tested.add(name)
  return [...tested].sort()
}

/**
 * The `bun run` command that tests a selection, or `null` when nothing is to test. It runs the `test` script one
 * workspace at a time and keeps going after a failure: without `--no-exit-on-error` the first failing workspace stops
 * the rest and hides their failures. It never passes `--changed` to `bun test`, whose import graph does not follow an
 * import of another workspace by its name, so a dependent's failure would pass.
 */
export const testCommand = (selection: Selection): string[] | null => {
  const filters = selection.all
    ? ['--filter', '*']
    : [
        ...selection.withDependents.flatMap((name) => ['--filter', `...${name}`]),
        ...selection.alone.flatMap((name) => ['--filter', name]),
      ]
  if (filters.length === 0) return null
  return [...TEST_PREFIX, ...filters, 'test']
}

const TEST_PREFIX = ['bun', 'run', '--sequential', '--no-exit-on-error']

/**
 * The `bun run` command that tests exactly the named workspaces, one `--filter <name>` each, or `null` for none. It is
 * how an exclusion is applied: `--filter '...<name>'` pulls in every dependent of `name`, so it could bring back an
 * excluded workspace that depends on a kept one.
 */
export const testCommandFor = (names: string[]): string[] | null =>
  names.length === 0 ? null : [...TEST_PREFIX, ...names.flatMap((name) => ['--filter', name]), 'test']

/**
 * The `bun run` command that tests the named workspaces with extra `bun test` flags. Verified on Bun 1.5: the flags go
 * straight after `test`, no `--` needed, but `--sequential` makes `bun run --filter` drop them, so it is left out.
 */
export const testCommandWith = (names: string[], flags: string[]): string[] => [
  'bun',
  'run',
  ...names.flatMap((name) => ['--filter', name]),
  'test',
  ...flags,
]
