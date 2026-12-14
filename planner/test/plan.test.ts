import { describe, expect, test } from 'bun:test'
import { CORE_JOBS, matchOnDemand, parseConfig, type PlanConfig, planJobs, selectionRules } from '../src'
import { RULES, WORKSPACES } from './fixture'

const CONFIG: PlanConfig = {
  jobs: {
    db: ['packages/database/**'],
    'env-leak': ['apps/admin/**', 'apps/web/**'],
    workflows: ['.github/**'],
  },
  unlabeled: ['workflows'],
  unitGroups: { api: ['@acme/api'], admin: ['@acme/admin'] },
  readers: RULES.readers,
  repositoryWide: RULES.repositoryWide,
}

const ALL_JOBS = [...CORE_JOBS, 'db', 'env-leak', 'workflows']
const ALL_GROUPS = ['api', 'admin', 'rest']
const ALL_MATRIX = ALL_GROUPS.map((group) => ({ group, shard: '', name: group }))

const pr = (files: string[], draft = false, ciLabel = true) =>
  planJobs({ files, event: 'pull_request', draft, ciLabel }, WORKSPACES, CONFIG)

const unlabeled = (files: string[]) => pr(files, false, false)

describe('planJobs on a pull request', () => {
  test('UC1: a change made only of documents checks the format and runs no test', () => {
    expect(pr(['docs/ARCHITECTURE.md', 'docs/adr/0012-ci.md', 'README.md'])).toMatchObject({
      jobs: ['static'],
      scope: 'none',
    })
  })

  test('UC2: a draft only checks the format, whatever it touches', () => {
    expect(pr(['bun.lock', 'packages/core/src/rules.ts'], true)).toMatchObject({
      jobs: ['static'],
      scope: 'none',
    })
  })

  test('UC3: a change in one domain package runs the core jobs on the affected tests, and no repository job', () => {
    expect(pr(['packages/core/src/rules.ts'])).toEqual({
      jobs: [...CORE_JOBS],
      scope: 'affected',
      unitGroups: ALL_GROUPS,
      unitMatrix: ALL_MATRIX,
      reason: 'touched @acme/core',
    })
  })

  test('UC4: a change under a repository job glob adds that job', () => {
    expect(pr(['packages/database/src/schemas/orders.ts']).jobs).toEqual([...CORE_JOBS, 'db'])
  })

  test('UC5: a change in a client app adds env-leak and nothing else', () => {
    expect(pr(['apps/admin/src/routes/orders.tsx'])).toMatchObject({
      jobs: [...CORE_JOBS, 'env-leak'],
      scope: 'affected',
    })
  })

  test('UC6: the lockfile, a root config or a workflow runs every job and every test', () => {
    for (const file of ['bun.lock', 'bunfig.toml', 'package.json', '.github/workflows/ci.yml'])
      expect(pr([file])).toMatchObject({ jobs: ALL_JOBS, scope: 'all', unitGroups: ALL_GROUPS })
  })

  test('a document beside code does not widen the plan', () => {
    expect(pr(['docs/TESTING.md', 'packages/core/src/rules.ts'])).toMatchObject({
      jobs: [...CORE_JOBS],
      scope: 'affected',
    })
  })

  test('a document a workspace test reads runs the core jobs, not everything', () => {
    expect(pr(['docs/runbooks/onboarding.md'])).toMatchObject({ jobs: [...CORE_JOBS], scope: 'affected' })
  })

  test('an empty change only checks the format', () => {
    expect(pr([])).toMatchObject({ jobs: ['static'], scope: 'none' })
  })
})

describe('planJobs on a pull request without the ci label', () => {
  test('a change in a workspace runs the core jobs on the affected tests', () => {
    expect(unlabeled(['packages/core/src/rules.ts'])).toMatchObject({
      jobs: [...CORE_JOBS],
      scope: 'affected',
      unitGroups: ALL_GROUPS,
    })
  })

  test('a repository job whose globs match does not run', () => {
    expect(unlabeled(['packages/database/src/schemas/orders.ts'])).toMatchObject({
      jobs: [...CORE_JOBS],
      scope: 'affected',
    })
    expect(unlabeled(['apps/admin/src/routes/orders.tsx'])).toMatchObject({ jobs: [...CORE_JOBS], scope: 'affected' })
  })

  test('a file outside every workspace runs the core jobs on every test, and no repository job', () => {
    for (const file of ['bun.lock', 'bunfig.toml', 'package.json'])
      expect(unlabeled([file])).toMatchObject({ jobs: [...CORE_JOBS], scope: 'all', unitGroups: ALL_GROUPS })
  })

  test('a change under .github keeps the workflows job, which the config allows without the label', () => {
    expect(unlabeled(['.github/workflows/ci.yml'])).toMatchObject({
      jobs: [...CORE_JOBS, 'workflows'],
      scope: 'all',
      unitGroups: ALL_GROUPS,
    })
    expect(unlabeled(['.github/ci/plan.json', 'packages/database/src/schemas/orders.ts']).jobs).toEqual([
      ...CORE_JOBS,
      'workflows',
    ])
  })

  test('the workflows job does not run when nothing under .github changed', () => {
    expect(unlabeled(['bun.lock', 'apps/admin/src/app.tsx']).jobs).not.toContain('workflows')
  })

  test('with no unlabeled list in the config, no repository job runs', () => {
    const { unlabeled: _, ...config } = CONFIG
    expect(
      planJobs(
        { files: ['.github/workflows/ci.yml'], event: 'pull_request', draft: false, ciLabel: false },
        WORKSPACES,
        config,
      ).jobs,
    ).toEqual([...CORE_JOBS])
  })

  test('a change made only of documents still checks the format only', () => {
    expect(unlabeled(['docs/ARCHITECTURE.md', 'README.md'])).toMatchObject({
      jobs: ['static'],
      scope: 'none',
      unitGroups: [],
    })
  })

  test('a draft still checks the format only', () => {
    expect(pr(['.github/workflows/ci.yml', 'packages/core/src/rules.ts'], true, false)).toMatchObject({
      jobs: ['static'],
      scope: 'none',
      unitGroups: [],
    })
  })
})

describe('the unit groups of a plan', () => {
  test('scope all runs every named group, in config order, then rest', () => {
    expect(planJobs({ files: [], event: 'push', draft: false }, WORKSPACES, CONFIG).unitGroups).toEqual([
      'api',
      'admin',
      'rest',
    ])
  })

  test('with no named group, every workspace is in rest', () => {
    const { unitGroups: _, ...config } = CONFIG
    expect(
      planJobs({ files: ['bun.lock'], event: 'pull_request', draft: false }, WORKSPACES, config).unitGroups,
    ).toEqual(['rest'])
    expect(
      planJobs({ files: ['packages/core/src/rules.ts'], event: 'pull_request', draft: false }, WORKSPACES, config)
        .unitGroups,
    ).toEqual(['rest'])
  })

  test('scope affected runs the groups of the dependents too, even through another dependent', () => {
    expect(pr(['packages/database/src/schemas/orders.ts'])).toMatchObject({
      scope: 'affected',
      unitGroups: ['api', 'admin', 'rest'],
    })
  })

  test('scope affected leaves out a group none of whose workspaces is tested', () => {
    expect(pr(['packages/helpers/src/dates.ts'])).toMatchObject({ scope: 'affected', unitGroups: ['rest'] })
  })

  test('a reader of the change brings its group, without its dependents', () => {
    expect(pr(['apps/web/src/pages/login.astro'])).toMatchObject({ scope: 'affected', unitGroups: ['admin', 'rest'] })
  })

  test('a document a test reads runs only the group of that test', () => {
    expect(pr(['docs/runbooks/onboarding.md'])).toMatchObject({ scope: 'affected', unitGroups: ['rest'] })
  })

  test('scope none runs no group', () => {
    expect(pr(['docs/ARCHITECTURE.md']).unitGroups).toEqual([])
    expect(pr(['packages/core/src/rules.ts'], true).unitGroups).toEqual([])
  })

  test('every plan that runs unit runs at least one group', () => {
    for (const files of [['README.md', 'docs/runbooks/onboarding.md'], ['apps/api/src/index.ts'], ['bun.lock']])
      for (const ciLabel of [true, false]) {
        const plan = pr(files, false, ciLabel)
        expect(plan.jobs).toContain('unit')
        expect(plan.unitGroups.length).toBeGreaterThan(0)
      }
  })
})

describe('planJobs outside a pull request', () => {
  test('a push to main ignores the ci label', () => {
    expect(
      planJobs({ files: ['README.md'], event: 'push', draft: false, ciLabel: false }, WORKSPACES, CONFIG).jobs,
    ).toEqual(ALL_JOBS)
  })

  test('UC7: a push to main runs every job and every test, even for a document', () => {
    expect(planJobs({ files: ['README.md'], event: 'push', draft: false }, WORKSPACES, CONFIG)).toEqual({
      jobs: ALL_JOBS,
      scope: 'all',
      unitGroups: ALL_GROUPS,
      unitMatrix: ALL_MATRIX,
      reason: 'a push runs every job',
    })
  })

  test('a manual run, a schedule and a merge group run everything too', () => {
    for (const event of ['workflow_dispatch', 'schedule', 'merge_group'])
      expect(planJobs({ files: [], event, draft: false }, WORKSPACES, CONFIG)).toMatchObject({
        jobs: ALL_JOBS,
        scope: 'all',
      })
  })
})

const SHARDED: PlanConfig = { ...CONFIG, shards: { api: 3 }, timings: { api: 'ci/timings/api.json' } }

describe('the unit matrix of a plan', () => {
  const prSharded = (files: string[], draft = false) =>
    planJobs({ files, event: 'pull_request', draft }, WORKSPACES, SHARDED)

  test('with no shards, one job per group, named after it', () => {
    expect(pr(['bun.lock']).unitMatrix).toEqual(ALL_MATRIX)
  })

  test('a sharded group becomes one job per shard, in the order of the groups', () => {
    expect(prSharded(['bun.lock']).unitMatrix).toEqual([
      { group: 'api', shard: '1/3', name: 'api 1/3' },
      { group: 'api', shard: '2/3', name: 'api 2/3' },
      { group: 'api', shard: '3/3', name: 'api 3/3' },
      { group: 'admin', shard: '', name: 'admin' },
      { group: 'rest', shard: '', name: 'rest' },
    ])
  })

  test('is empty when no unit test runs', () => {
    expect(prSharded(['bun.lock'], true)).toMatchObject({ unitGroups: [], unitMatrix: [] })
  })

  test('leaves out a sharded group the affected tests do not reach', () => {
    const plan = prSharded(['apps/web/src/app.tsx'])
    expect(plan.unitGroups).toEqual(['admin', 'rest'])
    expect(plan.unitMatrix).toEqual([
      { group: 'admin', shard: '', name: 'admin' },
      { group: 'rest', shard: '', name: 'rest' },
    ])
  })
})

describe('parseConfig of shards and timings', () => {
  const base = { jobs: {}, unitGroups: { api: ['@acme/api'], admin: ['@acme/admin'] } }

  test('accepts shards of a unit group and the timings of a sharded group', () => {
    expect(parseConfig({ ...base, shards: { api: 2, admin: 20 }, timings: { api: 'ci/api.json' } })).toEqual({
      ...base,
      shards: { api: 2, admin: 20 },
      timings: { api: 'ci/api.json' },
    })
  })

  test('refuses shards that are not a map, a group the config does not name, or rest', () => {
    expect(parseConfig({ ...base, shards: [2] })).toBe('"shards" must map a unit group to its number of shards')
    expect(parseConfig({ ...base, shards: { web: 2 } })).toBe('"web" in "shards" is not a group of "unitGroups"')
    expect(parseConfig({ jobs: {}, shards: { api: 2 } })).toBe('"api" in "shards" is not a group of "unitGroups"')
    expect(parseConfig({ ...base, shards: { rest: 2 } })).toBe(
      '"rest" cannot be sharded: it is not a group of "unitGroups"',
    )
  })

  test('refuses shards of a group with more than one workspace', () => {
    const config = { jobs: {}, unitGroups: { data: ['@acme/db', '@acme/finance'] }, shards: { data: 2 } }
    expect(parseConfig(config)).toBe('"data" in "shards" must be a group of exactly one workspace')
  })

  test('refuses a count that is not a whole number from 2 to 20', () => {
    const message = '"api" needs a whole number of shards from 2 to 20'
    for (const count of [1, 21, 2.5, '3', null, 0, -2])
      expect(parseConfig({ ...base, shards: { api: count } })).toBe(message)
  })

  test('refuses timings that are not a map, for an unsharded group, or a path outside the repository', () => {
    const shards = { api: 2 }
    expect(parseConfig({ ...base, shards, timings: 'x' })).toBe(
      '"timings" must map a sharded group to the path of its timings file',
    )
    expect(parseConfig({ ...base, shards, timings: { admin: 'a.json' } })).toBe(
      '"admin" in "timings" is not a group of "shards"',
    )
    expect(parseConfig({ ...base, timings: { api: 'a.json' } })).toBe('"api" in "timings" is not a group of "shards"')
    const message = '"api" needs a path inside the repository, relative to its root'
    for (const path of ['', '/abs/a.json', '../a.json', 3])
      expect(parseConfig({ ...base, shards, timings: { api: path } })).toBe(message)
  })
})

describe('parseConfig', () => {
  test('accepts jobs mapped to globs', () => {
    expect(parseConfig({ jobs: { 'env-leak': ['apps/admin/**'] } })).toEqual({
      jobs: { 'env-leak': ['apps/admin/**'] },
    })
  })

  test('accepts a repository with no job of its own', () => {
    expect(parseConfig({ jobs: {} })).toEqual({ jobs: {} })
  })

  test('refuses a config without jobs', () => {
    expect(parseConfig({})).toBe('the config needs a "jobs" object')
    expect(parseConfig(null)).toBe('the config needs a "jobs" object')
    expect(parseConfig({ jobs: [] })).toBe('"jobs" must map a job to its globs')
  })

  test('refuses a job that would shadow a core job', () => {
    expect(parseConfig({ jobs: { unit: ['**'] } })).toBe('"unit" is a core job and runs on its own')
  })

  test('refuses a name a workflow cannot call as ci:<name>', () => {
    expect(parseConfig({ jobs: { 'Env Leak': ['apps/**'] } })).toBe(
      '"Env Leak" is not a job name: lowercase letters, digits and hyphens',
    )
  })

  test('refuses a job with no glob, or a glob that is not text', () => {
    expect(parseConfig({ jobs: { db: [] } })).toBe('"db" needs a non-empty list of globs')
    expect(parseConfig({ jobs: { db: [1] } })).toBe('"db" needs a non-empty list of globs')
  })

  test('accepts the repository jobs allowed without the ci label, and the unit groups', () => {
    const raw = {
      jobs: { workflows: ['.github/**'] },
      unlabeled: ['workflows'],
      unitGroups: { api: ['@acme/api'], admin: ['@acme/admin', '@acme/not-a-workspace'] },
    }
    expect(parseConfig(raw)).toEqual(raw)
  })

  test('refuses an unlabeled list that is not a list of repository jobs', () => {
    expect(parseConfig({ jobs: {}, unlabeled: 'workflows' })).toBe('"unlabeled" must list repository jobs')
    expect(parseConfig({ jobs: {}, unlabeled: [1] })).toBe('"unlabeled" must list repository jobs')
    expect(parseConfig({ jobs: { db: ['**'] }, unlabeled: ['workflows'] })).toBe(
      '"workflows" in "unlabeled" is not a job of "jobs"',
    )
  })

  test('refuses unit groups that are not a map of group to workspace names', () => {
    expect(parseConfig({ jobs: {}, unitGroups: [] })).toBe('"unitGroups" must map a group to its workspaces')
    expect(parseConfig({ jobs: {}, unitGroups: null })).toBe('"unitGroups" must map a group to its workspaces')
    expect(parseConfig({ jobs: {}, unitGroups: { api: [] } })).toBe('"api" needs a non-empty list of workspace names')
    expect(parseConfig({ jobs: {}, unitGroups: { api: '@acme/api' } })).toBe(
      '"api" needs a non-empty list of workspace names',
    )
    expect(parseConfig({ jobs: {}, unitGroups: { api: [1] } })).toBe('"api" needs a non-empty list of workspace names')
  })

  test('refuses a group name a workflow cannot pass, the implicit rest, and a workspace in two groups', () => {
    expect(parseConfig({ jobs: {}, unitGroups: { 'Api Tests': ['@acme/api'] } })).toBe(
      '"Api Tests" is not a group name: lowercase letters, digits and hyphens',
    )
    expect(parseConfig({ jobs: {}, unitGroups: { rest: ['@acme/api'] } })).toBe(
      '"rest" is the group of every workspace no other group lists',
    )
    expect(parseConfig({ jobs: {}, unitGroups: { api: ['@acme/api'], web: ['@acme/api'] } })).toBe(
      '"@acme/api" is in two unit groups',
    )
  })
})

describe('on-demand jobs', () => {
  const ON_DEMAND: PlanConfig = { ...CONFIG, onDemand: { e2e: ['apps/web/**', 'bun.lock'] } }

  test('never enter the plan, whatever the change touches', () => {
    for (const files of [['apps/web/src/page.astro'], ['bun.lock']])
      expect(planJobs({ files, event: 'pull_request', draft: false }, WORKSPACES, ON_DEMAND)).toEqual(
        planJobs({ files, event: 'pull_request', draft: false }, WORKSPACES, CONFIG),
      )
    expect(planJobs({ files: [], event: 'push', draft: false }, WORKSPACES, ON_DEMAND).jobs).toEqual(ALL_JOBS)
  })

  test('a pull request runs one when a changed file matches its paths, naming the first few', () => {
    const files = ['README.md', 'apps/web/a.ts', 'apps/web/b.ts', 'apps/web/c.ts', 'apps/web/d.ts', 'bun.lock']
    expect(matchOnDemand({ job: 'e2e', files, event: 'pull_request' }, ON_DEMAND)).toEqual({
      job: 'e2e',
      run: true,
      reason: "apps/web/a.ts, apps/web/b.ts, apps/web/c.ts and 2 more match e2e's paths",
    })
    expect(matchOnDemand({ job: 'e2e', files: ['bun.lock'], event: 'pull_request' }, ON_DEMAND)).toEqual({
      job: 'e2e',
      run: true,
      reason: "bun.lock matches e2e's paths",
    })
  })

  test('a pull request that touches none of its paths skips it', () => {
    expect(matchOnDemand({ job: 'e2e', files: ['docs/TESTING.md'], event: 'pull_request' }, ON_DEMAND)).toEqual({
      job: 'e2e',
      run: false,
      reason: "no changed file matches e2e's paths",
    })
  })

  test('a manual run always runs it', () => {
    expect(matchOnDemand({ job: 'e2e', files: [], event: 'workflow_dispatch' }, ON_DEMAND)).toEqual({
      job: 'e2e',
      run: true,
      reason: 'a workflow_dispatch runs it',
    })
  })

  test('refuses a job that is not on demand', () => {
    expect(matchOnDemand({ job: 'db', files: [], event: 'pull_request' }, ON_DEMAND)).toBe(
      '"db" is not an on-demand job (on demand: e2e)',
    )
    expect(matchOnDemand({ job: 'e2e', files: [], event: 'pull_request' }, CONFIG)).toBe(
      '"e2e" is not an on-demand job (on demand: none)',
    )
  })
})

describe('parseConfig of on-demand jobs', () => {
  test('accepts jobs mapped to globs', () => {
    const raw = { jobs: { db: ['packages/database/**'] }, onDemand: { e2e: ['apps/**', 'bun.lock'] } }
    expect(parseConfig(raw)).toEqual(raw)
  })

  test('refuses a shape that is not a map of job to non-empty globs', () => {
    expect(parseConfig({ jobs: {}, onDemand: [] })).toBe('"onDemand" must map a job to its globs')
    expect(parseConfig({ jobs: {}, onDemand: null })).toBe('"onDemand" must map a job to its globs')
    expect(parseConfig({ jobs: {}, onDemand: { e2e: [] } })).toBe('"e2e" needs a non-empty list of globs')
    expect(parseConfig({ jobs: {}, onDemand: { e2e: 'apps/**' } })).toBe('"e2e" needs a non-empty list of globs')
    expect(parseConfig({ jobs: {}, onDemand: { e2e: [1] } })).toBe('"e2e" needs a non-empty list of globs')
    expect(parseConfig({ jobs: {}, onDemand: { E2E: ['apps/**'] } })).toBe(
      '"E2E" is not a job name: lowercase letters, digits and hyphens',
    )
  })

  test('refuses a name that is also a job of "jobs"', () => {
    expect(parseConfig({ jobs: { e2e: ['apps/**'] }, onDemand: { e2e: ['apps/**'] } })).toBe(
      '"e2e" is in both "jobs" and "onDemand"',
    )
  })
})

const SKIP_CONFIG: PlanConfig = {
  ...CONFIG,
  skip: { label: 'skip-ci', unless: ['bun.lock', 'package.json', '**/package.json'] },
}

type SkipOptions = { ciLabel?: boolean; skipLabel?: boolean; draft?: boolean; config?: PlanConfig }

const skipped = (files: string[], options: SkipOptions = {}) => {
  const { config = SKIP_CONFIG, ...flags } = options
  return planJobs(
    { files, event: 'pull_request', draft: false, ciLabel: false, skipLabel: true, ...flags },
    WORKSPACES,
    config,
  )
}

const CODE = ['packages/helpers/src/a.ts']

describe('planJobs on a pull request with the skip label', () => {
  test('a code change runs no job', () => {
    expect(skipped(CODE)).toMatchObject({ jobs: [], scope: 'none', unitGroups: [] })
  })

  test('a change under .github keeps the workflows job', () => {
    expect(skipped(['.github/workflows/ci.yml'])).toMatchObject({ jobs: ['workflows'], scope: 'none' })
  })

  test('a dependency change runs the normal plan', () => {
    expect(skipped(['bun.lock']).jobs).toContain('unit')
    expect(skipped(['apps/web/package.json']).jobs).toContain('unit')
  })

  test('the ci label, or an unknown label state, runs the normal plan', () => {
    expect(skipped(CODE, { ciLabel: true }).jobs).toContain('unit')
    expect(skipped(CODE, { ciLabel: undefined }).jobs).toContain('unit')
  })

  test('without the skip label, or without skip in the config, it runs the normal plan', () => {
    expect(skipped(CODE, { skipLabel: false }).jobs).toContain('unit')
    expect(skipped(CODE, { config: CONFIG }).jobs).toContain('unit')
  })

  test('a draft still only checks the format', () => {
    expect(skipped(CODE, { draft: true })).toMatchObject({ jobs: ['static'], scope: 'none' })
  })
})

describe('parseConfig of skip', () => {
  const parse = (skip: unknown) => parseConfig({ jobs: {}, skip })

  test('accepts a label and globs', () => {
    expect(parse({ label: 'skip-ci', unless: [] })).toEqual({ jobs: {}, skip: { label: 'skip-ci', unless: [] } })
  })

  test('refuses an empty label, the ci label and a non-list unless', () => {
    expect(parse({ label: '', unless: [] })).toBeTypeOf('string')
    expect(parse({ label: 'ci', unless: [] })).toBeTypeOf('string')
    expect(parse({ label: 'skip-ci', unless: 'bun.lock' })).toBeTypeOf('string')
    expect(parse([])).toBeTypeOf('string')
  })
})

describe('parseConfig of the selection rules', () => {
  const parse = (extra: Record<string, unknown>) => parseConfig({ jobs: {}, ...extra })

  test('accepts documents, readers, repositoryWide and rootRunners', () => {
    const raw = {
      jobs: {},
      documents: ['README.md', 'docs/'],
      readers: { 'apps/web/': ['@acme/admin'], 'docs/runbooks/onboarding.md': ['@acme/seed'] },
      repositoryWide: ['@acme/audit'],
      rootRunners: { '@acme/lint': 'runs the root linter' },
    }
    expect(parseConfig(raw)).toEqual(raw)
  })

  test('refuses documents that are not a list of paths', () => {
    expect(parse({ documents: 'README.md' })).toBe('"documents" must list paths')
    expect(parse({ documents: [1] })).toBe('"documents" must list paths')
  })

  test('refuses readers that are not a map of path to workspace names', () => {
    expect(parse({ readers: [] })).toBe('"readers" must map a path to its workspaces')
    expect(parse({ readers: null })).toBe('"readers" must map a path to its workspaces')
    expect(parse({ readers: 'apps/web/' })).toBe('"readers" must map a path to its workspaces')
  })

  test('refuses a reader path whose value is not a non-empty list of names', () => {
    expect(parse({ readers: { 'apps/web/': '@acme/admin' } })).toBe(
      '"apps/web/" needs a non-empty list of workspace names',
    )
    expect(parse({ readers: { 'apps/web/': [] } })).toBe('"apps/web/" needs a non-empty list of workspace names')
    expect(parse({ readers: { 'apps/web/': [1] } })).toBe('"apps/web/" needs a non-empty list of workspace names')
  })

  test('refuses repositoryWide that is not a list of workspace names', () => {
    expect(parse({ repositoryWide: '@acme/audit' })).toBe('"repositoryWide" must list workspace names')
    expect(parse({ repositoryWide: [1] })).toBe('"repositoryWide" must list workspace names')
  })

  test('refuses rootRunners that are not a map of workspace to reason', () => {
    expect(parse({ rootRunners: [] })).toBe('"rootRunners" must map a workspace to its reason')
    expect(parse({ rootRunners: null })).toBe('"rootRunners" must map a workspace to its reason')
    expect(parse({ rootRunners: { '@acme/lint': 1 } })).toBe('"@acme/lint" needs a reason in text')
  })
})

describe('selectionRules', () => {
  test('applies the defaults when the config leaves the keys out', () => {
    expect(selectionRules({ jobs: {} })).toEqual({
      documents: ['README.md', 'AGENTS.md', 'docs/'],
      readers: {},
      repositoryWide: [],
    })
  })

  test('takes the keys the config sets', () => {
    expect(selectionRules({ jobs: {}, documents: ['notes/'], readers: RULES.readers, repositoryWide: ['@acme/audit'] })).toEqual({
      documents: ['notes/'],
      readers: RULES.readers,
      repositoryWide: ['@acme/audit'],
    })
  })

  test('a plan without the keys treats the default documents as documents and any other root file as a change to all', () => {
    const plan = (file: string) =>
      planJobs({ files: [file], event: 'pull_request', draft: false }, WORKSPACES, { jobs: {} })
    expect(plan('docs/guide.md')).toMatchObject({ scope: 'none' })
    expect(plan('CHANGELOG.md')).toMatchObject({ scope: 'all' })
  })
})
