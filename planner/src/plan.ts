import { Glob } from 'bun'
import { DEFAULT_DOCUMENTS, type SelectionRules, selectWorkspaces, testedWorkspaces, type Workspace } from './select'

export const CONFIG_PATH = '.github/ci/plan.json'

/** The jobs every change that is more than documents runs: format, types and unit tests. */
export const CORE_JOBS = ['static', 'typecheck', 'unit'] as const

/** The unit group of every workspace that no group of the config lists. */
export const REST_GROUP = 'rest'

/**
 * The jobs a repository adds to its CI, each run only when a changed file matches one of its globs (for example
 * `env-leak` for the client apps), and `unlabeled`, those of them a pull request without the `ci` label still runs.
 * `unitGroups` splits the unit tests into groups CI runs side by side, each a list of workspace names; every workspace
 * no group lists is in `rest`. It lives in `.github/ci/plan.json`, so a project changes its jobs without touching this
 * runner. `onDemand` lists the jobs that run only when asked (a label or a manual run, as their
 * own workflow decides), each gated by its globs on a pull request; they never enter the plan. `skip` names the label
 * that skips the build and the tests of a pull request, unless a changed file matches one of its `unless` globs.
 * `documents`, `readers` and `repositoryWide` are the selection rules (see `SelectionRules`; `selectionRules` applies
 * their defaults). `rootRunners` maps a workspace to why its tests run from the repository root; selection does not
 * use it, it is kept for a project's own test that every path a test reads is covered. `shards` maps a unit group to the
 * number of CI jobs its test files are split across (2 to 20). `timings` maps a sharded group to the path, from the
 * repository root, of the committed JSON of per-file durations that balances its shards.
 */
export type PlanConfig = {
  jobs: Record<string, string[]>
  unlabeled?: string[]
  unitGroups?: Record<string, string[]>
  onDemand?: Record<string, string[]>
  skip?: { label: string; unless: string[] }
  documents?: string[]
  readers?: Record<string, string[]>
  repositoryWide?: string[]
  rootRunners?: Record<string, string>
  shards?: Record<string, number>
  timings?: Record<string, string>
}

/**
 * What triggered the CI run, as GitHub names it, whether the pull request is still a draft, and whether it carries
 * the `ci` label that opts it into the repository jobs (absent means it does: a dev machine has no label to check).
 * `skipLabel` tells whether it carries the config's skip label.
 */
export type PlanInput = { files: string[]; event: string; draft: boolean; ciLabel?: boolean; skipLabel?: boolean }

/**
 * The jobs one CI run executes, the scope of the unit tests (`all` runs every test, `affected` only those of the
 * changed workspaces, their dependents and their readers, `none` runs no unit test), and the unit groups that have a
 * test to run in that scope. `unitMatrix` lists the unit jobs of those groups, one per shard of a sharded group.
 */
export type Plan = {
  jobs: string[]
  scope: 'all' | 'affected' | 'none'
  unitGroups: string[]
  unitMatrix: UnitJob[]
  reason: string
}

/** One unit job of the CI matrix: a whole group (`shard` empty) or one shard `K/N` of a sharded group. */
export type UnitJob = { group: string; shard: string; name: string }

const CI_LABEL = 'ci'

const NAME = /^[a-z][a-z0-9-]*$/

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const parseUnitGroups = (unitGroups: unknown): Record<string, string[]> | string => {
  if (typeof unitGroups !== 'object' || unitGroups === null || Array.isArray(unitGroups))
    return '"unitGroups" must map a group to its workspaces'
  const grouped = new Set<string>()
  for (const [group, names] of Object.entries(unitGroups)) {
    if (!NAME.test(group)) return `"${group}" is not a group name: lowercase letters, digits and hyphens`
    if (group === REST_GROUP) return `"${REST_GROUP}" is the group of every workspace no other group lists`
    if (!isTextList(names) || names.length === 0) return `"${group}" needs a non-empty list of workspace names`
    for (const name of names) {
      if (grouped.has(name)) return `"${name}" is in two unit groups`
      grouped.add(name)
    }
  }
  return unitGroups as Record<string, string[]>
}

const parseOnDemand = (onDemand: unknown, jobs: object): Record<string, string[]> | string => {
  if (typeof onDemand !== 'object' || onDemand === null || Array.isArray(onDemand))
    return '"onDemand" must map a job to its globs'
  for (const [name, globs] of Object.entries(onDemand)) {
    if (!NAME.test(name)) return `"${name}" is not a job name: lowercase letters, digits and hyphens`
    if (Object.hasOwn(jobs, name)) return `"${name}" is in both "jobs" and "onDemand"`
    if (!isTextList(globs) || globs.length === 0) return `"${name}" needs a non-empty list of globs`
  }
  return onDemand as Record<string, string[]>
}

const parseReaders = (readers: unknown): Record<string, string[]> | string => {
  if (typeof readers !== 'object' || readers === null || Array.isArray(readers))
    return '"readers" must map a path to its workspaces'
  for (const [path, names] of Object.entries(readers))
    if (!isTextList(names) || names.length === 0) return `"${path}" needs a non-empty list of workspace names`
  return readers as Record<string, string[]>
}

const parseRootRunners = (rootRunners: unknown): Record<string, string> | string => {
  if (typeof rootRunners !== 'object' || rootRunners === null || Array.isArray(rootRunners))
    return '"rootRunners" must map a workspace to its reason'
  for (const [name, reason] of Object.entries(rootRunners))
    if (typeof reason !== 'string') return `"${name}" needs a reason in text`
  return rootRunners as Record<string, string>
}

const MIN_SHARDS = 2
const MAX_SHARDS = 20

const parseShards = (
  shards: unknown,
  unitGroups: Record<string, string[]> | undefined,
): Record<string, number> | string => {
  if (typeof shards !== 'object' || shards === null || Array.isArray(shards))
    return '"shards" must map a unit group to its number of shards'
  for (const [group, count] of Object.entries(shards)) {
    if (group === REST_GROUP) return `"${REST_GROUP}" cannot be sharded: it is not a group of "unitGroups"`
    if (!Object.hasOwn(unitGroups ?? {}, group)) return `"${group}" in "shards" is not a group of "unitGroups"`
    // A sharded run cannot use `--sequential` (Bun then drops `--shard`), and one timings file is keyed by the paths of
    // one workspace's test files.
    if (unitGroups![group]!.length !== 1) return `"${group}" in "shards" must be a group of exactly one workspace`
    if (!Number.isInteger(count) || (count as number) < MIN_SHARDS || (count as number) > MAX_SHARDS)
      return `"${group}" needs a whole number of shards from ${MIN_SHARDS} to ${MAX_SHARDS}`
  }
  return shards as Record<string, number>
}

const parseTimings = (
  timings: unknown,
  shards: Record<string, number> | undefined,
): Record<string, string> | string => {
  if (typeof timings !== 'object' || timings === null || Array.isArray(timings))
    return '"timings" must map a sharded group to the path of its timings file'
  for (const [group, path] of Object.entries(timings)) {
    if (!Object.hasOwn(shards ?? {}, group)) return `"${group}" in "timings" is not a group of "shards"`
    if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.split('/').includes('..'))
      return `"${group}" needs a path inside the repository, relative to its root`
  }
  return timings as Record<string, string>
}

const parseSkip = (skip: unknown): PlanConfig['skip'] | string => {
  if (typeof skip !== 'object' || skip === null || Array.isArray(skip))
    return '"skip" must be an object with "label" and "unless"'
  const { label, unless } = skip as { label?: unknown; unless?: unknown }
  if (typeof label !== 'string' || !NAME.test(label))
    return '"skip.label" must be a label name: lowercase letters, digits and hyphens'
  if (label === CI_LABEL) return `"skip.label" cannot be "${CI_LABEL}", the label that always runs the plan`
  if (!isTextList(unless)) return '"skip.unless" must list globs'
  return { label, unless }
}

/** Reads the config file (`.github/ci/plan.json`), or returns why it is not a valid config. */
export const parseConfig = (raw: unknown): PlanConfig | string => {
  if (typeof raw !== 'object' || raw === null || !('jobs' in raw)) return 'the config needs a "jobs" object'
  const {
    jobs,
    unlabeled,
    unitGroups,
    onDemand,
    skip,
    documents,
    readers,
    repositoryWide,
    rootRunners,
    shards,
    timings,
  } = raw as {
    jobs: unknown
    unlabeled?: unknown
    unitGroups?: unknown
    onDemand?: unknown
    skip?: unknown
    documents?: unknown
    readers?: unknown
    repositoryWide?: unknown
    rootRunners?: unknown
    shards?: unknown
    timings?: unknown
  }
  if (typeof jobs !== 'object' || jobs === null || Array.isArray(jobs)) return '"jobs" must map a job to its globs'
  for (const [name, globs] of Object.entries(jobs)) {
    if (!NAME.test(name)) return `"${name}" is not a job name: lowercase letters, digits and hyphens`
    if ((CORE_JOBS as readonly string[]).includes(name)) return `"${name}" is a core job and runs on its own`
    if (!isTextList(globs) || globs.length === 0) return `"${name}" needs a non-empty list of globs`
  }
  const config: PlanConfig = { jobs: jobs as Record<string, string[]> }
  if (unlabeled !== undefined) {
    if (!isTextList(unlabeled)) return '"unlabeled" must list repository jobs'
    const unknown = unlabeled.find((job) => !Object.hasOwn(jobs, job))
    if (unknown !== undefined) return `"${unknown}" in "unlabeled" is not a job of "jobs"`
    config.unlabeled = unlabeled
  }
  if (unitGroups !== undefined) {
    const groups = parseUnitGroups(unitGroups)
    if (typeof groups === 'string') return groups
    config.unitGroups = groups
  }
  if (onDemand !== undefined) {
    const parsed = parseOnDemand(onDemand, jobs)
    if (typeof parsed === 'string') return parsed
    config.onDemand = parsed
  }
  if (skip !== undefined) {
    const parsed = parseSkip(skip)
    if (typeof parsed === 'string') return parsed
    config.skip = parsed
  }
  if (documents !== undefined) {
    if (!isTextList(documents)) return '"documents" must list paths'
    config.documents = documents
  }
  if (readers !== undefined) {
    const parsed = parseReaders(readers)
    if (typeof parsed === 'string') return parsed
    config.readers = parsed
  }
  if (repositoryWide !== undefined) {
    if (!isTextList(repositoryWide)) return '"repositoryWide" must list workspace names'
    config.repositoryWide = repositoryWide
  }
  if (rootRunners !== undefined) {
    const parsed = parseRootRunners(rootRunners)
    if (typeof parsed === 'string') return parsed
    config.rootRunners = parsed
  }
  if (shards !== undefined) {
    const parsed = parseShards(shards, config.unitGroups)
    if (typeof parsed === 'string') return parsed
    config.shards = parsed
  }
  if (timings !== undefined) {
    const parsed = parseTimings(timings, config.shards)
    if (typeof parsed === 'string') return parsed
    config.timings = parsed
  }
  return config
}

/** The selection rules of a config, with the defaults for the keys it leaves out. */
export const selectionRules = (config: PlanConfig): SelectionRules => ({
  documents: config.documents ?? DEFAULT_DOCUMENTS,
  readers: config.readers ?? {},
  repositoryWide: config.repositoryWide ?? [],
})

/** Every unit group of the config: the named ones in config order, then `rest`. */
export const unitGroupNames = (config: PlanConfig): string[] => [...Object.keys(config.unitGroups ?? {}), REST_GROUP]

/** The unit group that runs a workspace's tests. */
export const groupOf = (name: string, config: PlanConfig): string =>
  Object.entries(config.unitGroups ?? {}).find(([, names]) => names.includes(name))?.[0] ?? REST_GROUP

/** The unit jobs of the groups, in order: a sharded group becomes one job per shard. */
export const unitMatrix = (groups: string[], config: PlanConfig): UnitJob[] =>
  groups.flatMap((group) => {
    const count = config.shards?.[group]
    if (count === undefined) return [{ group, shard: '', name: group }]
    return Array.from({ length: count }, (_, i) => {
      const shard = `${i + 1}/${count}`
      return { group, shard, name: `${group} ${shard}` }
    })
  })

const matchesAny = (files: string[], patterns: string[]): boolean =>
  patterns.some((pattern) => {
    const glob = new Glob(pattern)
    return files.some((file) => glob.match(file))
  })

/**
 * Decides what a CI run executes. A push to `main`, a manual run or a schedule runs every job and every test, so the
 * branch everyone builds on is always fully proven. A pull request runs less: a draft only checks the format, a change
 * made only of documents runs nothing else, and a file outside every workspace (the lockfile, a root config, the
 * workflows) runs every test, because nothing ties it to one workspace. Otherwise the unit tests are scoped to the
 * affected workspaces. Every other pull request runs the core jobs; with the `ci` label it adds every repository job
 * whose globs match a changed file (all of them when a file outside every workspace changed), and without it only those
 * that the config's `unlabeled` lists and whose globs match (the label is how the person spends Actions minutes on the
 * slower jobs). `unitGroups` lists the groups that have a test in the scope: every group for `all`, the groups of the
 * tested workspaces for `affected`, none for `none`. A pull request with the skip label of `skip` runs only the
 * `unlabeled` repository jobs its files match, unless it carries the `ci` label or changes a file of `skip.unless`.
 */
const decide = (input: PlanInput, workspaces: Workspace[], config: PlanConfig): Omit<Plan, 'unitMatrix'> => {
  const repositoryJobs = Object.keys(config.jobs).sort()
  const allGroups = unitGroupNames(config)
  if (input.event !== 'pull_request')
    return {
      jobs: [...CORE_JOBS, ...repositoryJobs],
      scope: 'all',
      unitGroups: allGroups,
      reason: `a ${input.event} runs every job`,
    }
  if (input.draft)
    return { jobs: ['static'], scope: 'none', unitGroups: [], reason: 'a draft pull request only checks the format' }
  const labelled = input.ciLabel !== false
  const allowed = labelled ? repositoryJobs : repositoryJobs.filter((job) => config.unlabeled?.includes(job))
  const matched = allowed.filter((job) => matchesAny(input.files, config.jobs[job]!))
  const { skip } = config
  if (skip && input.skipLabel === true && input.ciLabel === false && !matchesAny(input.files, skip.unless))
    return {
      jobs: repositoryJobs.filter(
        (job) => config.unlabeled?.includes(job) && matchesAny(input.files, config.jobs[job]!),
      ),
      scope: 'none',
      unitGroups: [],
      reason: `the ${skip.label} label skips the build and tests`,
    }
  const label = labelled ? '' : '; no ci label, so only the repository jobs in "unlabeled"'
  const selection = selectWorkspaces(input.files, workspaces, selectionRules(config))
  if (selection.all)
    return {
      jobs: [...CORE_JOBS, ...(labelled ? repositoryJobs : matched)],
      scope: 'all',
      unitGroups: allGroups,
      reason: `a file outside every workspace changed${label}`,
    }
  if (selection.withDependents.length === 0 && selection.alone.length === 0)
    return { jobs: ['static'], scope: 'none', unitGroups: [], reason: 'only documents changed' }
  const tested = testedWorkspaces(selection, workspaces)
  return {
    jobs: [...CORE_JOBS, ...matched],
    scope: 'affected',
    unitGroups: allGroups.filter((group) => tested.some((name) => groupOf(name, config) === group)),
    reason: `touched ${selection.withDependents.join(', ') || 'no workspace'}${label}`,
  }
}

/** `decide`'s plan with its unit matrix. */
export const planJobs = (input: PlanInput, workspaces: Workspace[], config: PlanConfig): Plan => {
  const decided = decide(input, workspaces, config)
  return { ...decided, unitMatrix: unitMatrix(decided.unitGroups, config) }
}

/** Whether an on-demand job runs, and why. */
export type OnDemandMatch = { job: string; run: boolean; reason: string }

const SHOWN_FILES = 3

/**
 * Decides whether an on-demand job that was asked for runs. A manual run always runs it; a pull request runs it only
 * when a changed file matches one of its globs, so a label on a change the job does not exercise costs nothing. Returns
 * why it cannot decide when the job is not one of `onDemand`.
 */
export const matchOnDemand = (
  input: { job: string; files: string[]; event: string },
  config: PlanConfig,
): OnDemandMatch | string => {
  const onDemand = config.onDemand ?? {}
  if (!Object.hasOwn(onDemand, input.job))
    return `"${input.job}" is not an on-demand job (on demand: ${Object.keys(onDemand).join(', ') || 'none'})`
  if (input.event !== 'pull_request') return { job: input.job, run: true, reason: `a ${input.event} runs it` }
  const globs = onDemand[input.job]!.map((pattern) => new Glob(pattern))
  const matched = input.files.filter((file) => globs.some((glob) => glob.match(file)))
  if (matched.length === 0)
    return { job: input.job, run: false, reason: `no changed file matches ${input.job}'s paths` }
  const more = matched.length > SHOWN_FILES ? ` and ${matched.length - SHOWN_FILES} more` : ''
  const verb = matched.length === 1 ? 'matches' : 'match'
  return {
    job: input.job,
    run: true,
    reason: `${matched.slice(0, SHOWN_FILES).join(', ')}${more} ${verb} ${input.job}'s paths`,
  }
}
