import { describe, expect, test } from 'bun:test'
import { CI_USAGE, type CiIo, CONFIG_PATH, ciMain, CORE_JOBS, type Workspace } from '../src'

const WORKSPACES: Workspace[] = [
  { dir: 'apps/admin', name: '@acme/admin' },
  { dir: 'apps/api', name: '@acme/api', dependencies: ['@acme/core'] },
  { dir: 'packages/core', name: '@acme/core' },
]

const REPOSITORY_WIDE = ['@acme/audit']

const GROUPED = {
  repositoryWide: REPOSITORY_WIDE,
  jobs: { 'env-leak': ['apps/admin/**'] },
  unitGroups: { api: ['@acme/api'], admin: ['@acme/admin'] },
}

const TEST_RUN = ['bun', 'run', '--sequential', '--no-exit-on-error']
const filters = (names: string[]) => names.flatMap((name) => ['--filter', name])

type Setup = {
  files?: string[] | { error: string }
  config?: unknown
  githubOutput?: string
  exitCodes?: number[]
  scripts?: string[]
  existing?: string[]
}

const io = ({
  files = [],
  config = { jobs: { 'env-leak': ['apps/admin/**'] }, repositoryWide: REPOSITORY_WIDE } as unknown,
  githubOutput,
  exitCodes = [],
  scripts = ['ci:static', 'ci:typecheck', 'ci:unit', 'ci:env-leak'],
  existing = [],
}: Setup) => {
  const out: string[] = []
  const err: string[] = []
  const runs: string[][] = []
  const bases: string[] = []
  const configPaths: string[] = []
  const outputs: { path: string; text: string }[] = []
  const cli: CiIo = {
    root: '/repo',
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    run: async (command) => {
      runs.push(command)
      return exitCodes[runs.length - 1] ?? 0
    },
    changedFiles: async (base) => {
      bases.push(base)
      return files
    },
    workspaces: async () => WORKSPACES,
    readConfig: async (_root, path) => {
      configPaths.push(path)
      return config === null ? undefined : config
    },
    scripts: async () => scripts,
    githubOutput,
    appendOutput: async (path, text) => {
      outputs.push({ path, text })
    },
    exists: async (path) => existing.includes(path),
    gh: async () => ({ ok: false, stdout: '', stderr: 'gh is not mocked' }),
    env: {},
  }
  return { cli, out, err, runs, bases, outputs, configPaths }
}

describe('ci plan', () => {
  test('prints the plan of the change against the base', async () => {
    const t = io({ files: ['apps/admin/src/app.tsx'] })
    expect(await ciMain(['plan', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.bases).toEqual(['origin/main'])
    expect(JSON.parse(t.out[0]!)).toEqual({
      jobs: [...CORE_JOBS, 'env-leak'],
      scope: 'affected',
      unitGroups: ['rest'],
      unitMatrix: [{ group: 'rest', shard: '', name: 'rest' }],
      reason: 'touched @acme/admin',
    })
  })

  test('writes the jobs, the scope, the unit groups and the unit matrix as step outputs on GitHub Actions', async () => {
    const t = io({ files: ['README.md'], githubOutput: '/runner/output' })
    expect(await ciMain(['plan', '--event', 'push', '--github-output'], t.cli)).toBe(0)
    expect(t.outputs).toEqual([
      {
        path: '/runner/output',
        text: `jobs=${JSON.stringify([...CORE_JOBS, 'env-leak'])}\nscope=all\nunit_groups=["rest"]\nunit_matrix=[{"group":"rest","shard":"","name":"rest"}]\n`,
      },
    ])
  })

  test('writes only the unit groups the affected tests reach', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], config: GROUPED, githubOutput: '/runner/output' })
    expect(await ciMain(['plan', '--github-output'], t.cli)).toBe(0)
    expect(t.outputs[0]!.text).toBe(
      `jobs=${JSON.stringify([...CORE_JOBS])}\nscope=affected\nunit_groups=["api","rest"]\nunit_matrix=[{"group":"api","shard":"","name":"api"},{"group":"rest","shard":"","name":"rest"}]\n`,
    )
  })

  test('writes no unit group when no unit test runs', async () => {
    const t = io({ files: ['README.md'], config: GROUPED, githubOutput: '/runner/output' })
    expect(await ciMain(['plan', '--github-output'], t.cli)).toBe(0)
    expect(t.outputs[0]!.text).toBe('jobs=["static"]\nscope=none\nunit_groups=[]\nunit_matrix=[]\n')
  })

  test('a draft pull request plans the format check only', async () => {
    const t = io({ files: ['bun.lock'] })
    expect(await ciMain(['plan', '--draft', 'true'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toMatchObject({ jobs: ['static'], scope: 'none' })
  })

  test('a pull request without the ci label plans the core jobs and no repository job', async () => {
    const t = io({ files: ['bun.lock', 'apps/admin/src/app.tsx'] })
    expect(await ciMain(['plan', '--ci-label', 'false'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toMatchObject({ jobs: [...CORE_JOBS], scope: 'all', unitGroups: ['rest'] })
  })

  test('--skip-label reaches the plan: a labelled pull request without the ci label skips', async () => {
    const t = io({
      files: ['apps/admin/src/app.tsx'],
      config: { ...GROUPED, skip: { label: 'skip-ci', unless: [] } },
    })
    expect(await ciMain(['plan', '--ci-label', 'false', '--skip-label', 'true'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toMatchObject({ jobs: [], scope: 'none', unitGroups: [] })
  })

  test('--github-output outside GitHub Actions fails instead of writing nowhere', async () => {
    const t = io({})
    expect(await ciMain(['plan', '--github-output'], t.cli)).toBe(1)
    expect(t.err).toEqual(['--github-output needs GITHUB_OUTPUT, which only GitHub Actions sets'])
  })

  test('a broken config names the file and the problem', async () => {
    const t = io({ config: { jobs: { static: ['**'] } } })
    expect(await ciMain(['plan'], t.cli)).toBe(1)
    expect(t.err).toEqual(['.github/ci/plan.json: "static" is a core job and runs on its own'])
  })

  test('exits 2 when git cannot list the change', async () => {
    const t = io({ files: { error: 'unknown revision' } })
    expect(await ciMain(['plan', '--base', 'nope'], t.cli)).toBe(2)
    expect(t.err).toEqual(['cannot list the change against nope: unknown revision'])
  })
})

describe('ci unit', () => {
  test('scope all runs every workspace test past the first failure, and reports the failure', async () => {
    const t = io({ exitCodes: [1] })
    expect(await ciMain(['unit', '--scope', 'all'], t.cli)).toBe(1)
    expect(t.runs).toEqual([['bun', 'run', '--sequential', '--no-exit-on-error', '--filter', '*', 'test']])
  })

  test('scope affected runs only the tests of the change against the base', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'] })
    expect(await ciMain(['unit', '--scope', 'affected', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.bases).toEqual(['origin/main'])
    expect(t.runs).toEqual([
      [
        'bun',
        'run',
        '--sequential',
        '--no-exit-on-error',
        '--filter',
        '...@acme/core',
        ...REPOSITORY_WIDE.flatMap((name) => ['--filter', name]),
        'test',
      ],
    ])
  })

  test('scope none runs nothing', async () => {
    const t = io({})
    expect(await ciMain(['unit', '--scope', 'none'], t.cli)).toBe(0)
    expect(t.runs).toEqual([])
  })

  test('a group with scope all runs only the workspaces of that group, one at a time, past a failure', async () => {
    const t = io({ config: GROUPED, exitCodes: [1] })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'api'], t.cli)).toBe(1)
    expect(t.runs).toEqual([[...TEST_RUN, '--filter', '@acme/api', 'test']])
  })

  test('rest with scope all runs every workspace no named group lists', async () => {
    const t = io({ config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'rest'], t.cli)).toBe(0)
    expect(t.runs).toEqual([[...TEST_RUN, '--filter', '@acme/core', 'test']])
  })

  test('a group with scope affected runs the affected tests that are in the group, dependents included', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'affected', '--group', 'api', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.bases).toEqual(['origin/main'])
    expect(t.runs).toEqual([[...TEST_RUN, '--filter', '@acme/api', 'test']])
  })

  test('rest with scope affected runs the affected tests outside every named group, readers included', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'affected', '--group', 'rest'], t.cli)).toBe(0)
    expect(t.runs).toEqual([[...TEST_RUN, ...filters([...REPOSITORY_WIDE, '@acme/core'].sort()), 'test']])
  })

  test('a group the change does not reach runs nothing, says so and passes', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'affected', '--group', 'admin'], t.cli)).toBe(0)
    expect(t.runs).toEqual([])
    expect(t.out).toEqual(['unit group admin: nothing to test (scope affected)'])
  })

  test('a group with scope none runs nothing', async () => {
    const t = io({ config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'none', '--group', 'api'], t.cli)).toBe(0)
    expect(t.runs).toEqual([])
  })

  test('refuses a group the config does not name', async () => {
    const t = io({ config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'web'], t.cli)).toBe(1)
    expect(t.runs).toEqual([])
    expect(t.err).toEqual(['unknown unit group: web (groups: api, admin, rest)'])
  })

  test('a group with scope affected exits 2 when git cannot list the change', async () => {
    const t = io({ files: { error: 'unknown revision' }, config: GROUPED })
    expect(await ciMain(['unit', '--scope', 'affected', '--group', 'api', '--base', 'nope'], t.cli)).toBe(2)
    expect(t.err).toEqual(['cannot list the change against nope: unknown revision'])
  })

  test('refuses a missing or unknown scope', async () => {
    for (const args of [['unit'], ['unit', '--scope', 'some']]) {
      const t = io({})
      expect(await ciMain(args, t.cli)).toBe(1)
      expect(t.err).toEqual(['unit needs --scope all, affected or none'])
    }
  })
})

const SHARDED = { ...GROUPED, shards: { api: 3 }, timings: { api: 'ci/timings/api.json' } }
const TIMINGS = '/repo/ci/timings/api.json'

describe('ci unit --shard', () => {
  test('runs one shard of the group, with its timings file when it exists', async () => {
    const t = io({ config: SHARDED, existing: [TIMINGS] })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'api', '--shard', '2/3'], t.cli)).toBe(0)
    expect(t.runs).toEqual([['bun', 'run', '--filter', '@acme/api', 'test', '--shard=2/3', `--timings=${TIMINGS}`]])
    expect(t.err).toEqual([])
  })

  test('warns once and runs without timings when the file does not exist', async () => {
    const t = io({ config: SHARDED })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'api', '--shard', '2/3'], t.cli)).toBe(0)
    expect(t.runs).toEqual([['bun', 'run', '--filter', '@acme/api', 'test', '--shard=2/3']])
    expect(t.err).toEqual([`warning: ${TIMINGS} does not exist; the shards split by file count`])
  })

  test('a sharded group with no timings path runs with the shard flag only', async () => {
    const t = io({ config: { ...SHARDED, timings: undefined } })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'api', '--shard', '1/3'], t.cli)).toBe(0)
    expect(t.runs).toEqual([['bun', 'run', '--filter', '@acme/api', 'test', '--shard=1/3']])
    expect(t.err).toEqual([])
  })

  test('refuses --shard without --group', async () => {
    const t = io({ config: SHARDED })
    expect(await ciMain(['unit', '--scope', 'all', '--shard', '1/3'], t.cli)).toBe(1)
    expect(t.err).toEqual(['--shard needs --group'])
    expect(t.runs).toEqual([])
  })

  test('refuses a group the config does not shard', async () => {
    const t = io({ config: SHARDED })
    expect(await ciMain(['unit', '--scope', 'all', '--group', 'admin', '--shard', '1/2'], t.cli)).toBe(1)
    expect(t.err).toEqual(['unit group admin has no "shards" in the config'])
    expect(t.runs).toEqual([])
  })

  test('refuses a count that is not the configured one, and a shard outside 1..N', async () => {
    for (const shard of ['1/2', '0/3', '4/3', '2', 'a/3']) {
      const t = io({ config: SHARDED })
      expect(await ciMain(['unit', '--scope', 'all', '--group', 'api', '--shard', shard], t.cli)).toBe(1)
      expect(t.err).toEqual([`--shard must be K/3 with K from 1 to 3 (got ${shard})`])
      expect(t.runs).toEqual([])
    }
  })

  test('with scope none runs nothing', async () => {
    const t = io({ config: SHARDED })
    expect(await ciMain(['unit', '--scope', 'none', '--group', 'api', '--shard', '1/3'], t.cli)).toBe(0)
    expect(t.runs).toEqual([])
  })
})

describe('ci timings', () => {
  test('runs the whole group at scope all with Bun writing the timings file', async () => {
    const t = io({ config: SHARDED })
    expect(await ciMain(['timings', '--group', 'api'], t.cli)).toBe(0)
    expect(t.runs).toEqual([
      ['bun', 'run', '--filter', '@acme/api', 'test', `--timings=${TIMINGS}`, '--update-timings'],
    ])
  })

  test('refuses a group with no timings path, an unknown group and a missing group', async () => {
    const cases: [string[], string][] = [
      [['timings', '--group', 'admin'], 'unit group admin has no "timings" path in the config'],
      [['timings', '--group', 'web'], 'unknown unit group: web (groups: api, admin, rest)'],
      [['timings'], 'timings needs --group <name>'],
    ]
    for (const [args, message] of cases) {
      const t = io({ config: SHARDED })
      expect(await ciMain(args, t.cli)).toBe(1)
      expect(t.err).toEqual([message])
      expect(t.runs).toEqual([])
    }
  })
})

describe('ci plan with shards', () => {
  test('writes one unit_matrix entry per shard as a step output', async () => {
    const t = io({ files: ['bun.lock'], config: SHARDED, githubOutput: '/runner/output' })
    expect(await ciMain(['plan', '--github-output'], t.cli)).toBe(0)
    expect(t.outputs[0]!.text).toContain('unit_groups=["api","admin","rest"]\n')
    const matrix = t.outputs[0]!.text.match(/^unit_matrix=(.*)$/m)![1]!
    expect(JSON.parse(matrix)).toEqual([
      { group: 'api', shard: '1/3', name: 'api 1/3' },
      { group: 'api', shard: '2/3', name: 'api 2/3' },
      { group: 'api', shard: '3/3', name: 'api 3/3' },
      { group: 'admin', shard: '', name: 'admin' },
      { group: 'rest', shard: '', name: 'rest' },
    ])
  })

  test('local runs a sharded group once, unsharded', async () => {
    const t = io({ files: ['bun.lock'], config: SHARDED })
    expect(await ciMain(['local'], t.cli)).toBe(0)
    const unitRuns = t.runs.filter((command) => command.includes('ci:unit'))
    expect(unitRuns.map((command) => command.slice(-2))).toEqual([
      ['--group', 'api'],
      ['--group', 'admin'],
      ['--group', 'rest'],
    ])
  })
})

describe('ci local', () => {
  test('runs every planned job in order through its ci:<job> script', async () => {
    const t = io({ files: ['apps/admin/src/app.tsx'] })
    expect(await ciMain(['local', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.runs).toEqual([
      ['bun', 'run', 'ci:static'],
      ['bun', 'run', 'ci:typecheck'],
      ['bun', 'run', 'ci:unit', '--scope', 'affected', '--base', 'origin/main', '--group', 'rest'],
      ['bun', 'run', 'ci:env-leak'],
    ])
    expect(t.out.at(-1)).toBe('env-leak: passed')
  })

  test('runs unit once per planned group, in order', async () => {
    const t = io({ files: ['bun.lock'], config: GROUPED })
    expect(await ciMain(['local', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.runs.filter((command) => command[2] === 'ci:unit')).toEqual(
      ['api', 'admin', 'rest'].map((group) => [
        'bun',
        'run',
        'ci:unit',
        '--scope',
        'all',
        '--base',
        'origin/main',
        '--group',
        group,
      ]),
    )
    expect(t.out).toContain('unit admin: passed')
  })

  test('keeps going after a failing job and exits with its code', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], exitCodes: [0, 2, 0] })
    expect(await ciMain(['local'], t.cli)).toBe(2)
    expect(t.runs).toHaveLength(3)
    expect(t.out.slice(-3)).toEqual(['static: passed', 'typecheck: failed (exit 2)', 'unit rest: passed'])
  })

  test('skips a planned job that has no ci:<job> script, which runs only in the workflow', async () => {
    const t = io({
      files: ['packages/core/src/rules.ts'],
      config: { jobs: { db: ['packages/core/**'] } },
      scripts: ['ci:static', 'ci:typecheck', 'ci:unit'],
    })
    expect(await ciMain(['local'], t.cli)).toBe(0)
    expect(t.runs.map((command) => command[2])).toEqual(['ci:static', 'ci:typecheck', 'ci:unit'])
    expect(t.out.at(-1)).toBe('db: skipped (no ci:db script; it runs on GitHub Actions or under act)')
  })
})

describe('ci arguments', () => {
  test('an unknown command or flag prints the usage and exits 1', async () => {
    for (const args of [
      [],
      ['deploy'],
      ['plan', '--fast'],
      ['plan', '--base'],
      ['plan', '--draft', 'yes'],
      ['plan', '--ci-label', 'yes'],
      ['unit', '--scope', 'all', '--group'],
      ['match', '--job'],
      ['plan', '--config'],
    ]) {
      const t = io({})
      expect(await ciMain(args, t.cli)).toBe(1)
      expect(t.err.at(-1)).toBe(CI_USAGE)
    }
  })
})

describe('ci match', () => {
  const E2E = { jobs: { 'env-leak': ['apps/admin/**'] }, onDemand: { e2e: ['apps/web/**', 'bun.lock'] } }

  test('a pull request that touches its paths runs the on-demand job', async () => {
    const t = io({ files: ['apps/web/src/page.astro'], config: E2E })
    expect(await ciMain(['match', '--job', 'e2e', '--base', 'origin/main'], t.cli)).toBe(0)
    expect(t.bases).toEqual(['origin/main'])
    expect(JSON.parse(t.out[0]!)).toEqual({
      job: 'e2e',
      run: true,
      reason: "apps/web/src/page.astro matches e2e's paths",
    })
  })

  test('a pull request made only of documents skips it', async () => {
    const t = io({ files: ['docs/TESTING.md', 'README.md'], config: E2E })
    expect(await ciMain(['match', '--job', 'e2e'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toEqual({ job: 'e2e', run: false, reason: "no changed file matches e2e's paths" })
  })

  test('a manual run always runs it', async () => {
    const t = io({ files: ['README.md'], config: E2E })
    expect(await ciMain(['match', '--job', 'e2e', '--event', 'workflow_dispatch'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toEqual({ job: 'e2e', run: true, reason: 'a workflow_dispatch runs it' })
  })

  test('writes run and reason as step outputs on GitHub Actions', async () => {
    const t = io({ files: ['README.md'], config: E2E, githubOutput: '/runner/output' })
    expect(await ciMain(['match', '--job', 'e2e', '--github-output'], t.cli)).toBe(0)
    expect(t.outputs).toEqual([
      { path: '/runner/output', text: "run=false\nreason=no changed file matches e2e's paths\n" },
    ])
  })

  test('refuses a job that is not on demand, and a missing job', async () => {
    const t = io({ files: ['apps/web/src/page.astro'], config: E2E })
    expect(await ciMain(['match', '--job', 'env-leak'], t.cli)).toBe(1)
    expect(t.out).toEqual([])
    expect(t.err).toEqual(['"env-leak" is not an on-demand job (on demand: e2e)'])
    const missing = io({ config: E2E })
    expect(await ciMain(['match'], missing.cli)).toBe(1)
    expect(missing.err).toEqual(['match needs --job <name>'])
  })

  test('exits 2 when git cannot list the change', async () => {
    const t = io({ files: { error: 'unknown revision' }, config: E2E })
    expect(await ciMain(['match', '--job', 'e2e', '--base', 'nope'], t.cli)).toBe(2)
    expect(t.err).toEqual(['cannot list the change against nope: unknown revision'])
  })
})

describe('ci --config', () => {
  test('reads .github/ci/plan.json unless told otherwise', async () => {
    const t = io({ files: ['README.md'] })
    await ciMain(['plan'], t.cli)
    expect(t.configPaths).toEqual([CONFIG_PATH])
    expect(CONFIG_PATH).toBe('.github/ci/plan.json')
  })

  test('reads the file the flag names, for every command', async () => {
    for (const args of [
      ['plan'],
      ['unit', '--scope', 'all', '--group', 'rest'],
      ['local'],
      ['match', '--job', 'e2e', '--event', 'workflow_dispatch'],
    ]) {
      const t = io({ files: ['README.md'], config: { jobs: {}, onDemand: { e2e: ['apps/**'] } } })
      await ciMain([...args, '--config', 'ci/other.json'], t.cli)
      expect(t.configPaths).toEqual(['ci/other.json'])
    }
  })

  test('the unit scope of a plan uses the same file for the selection rules', async () => {
    const t = io({ files: ['packages/core/src/rules.ts'], config: { jobs: {}, repositoryWide: ['@acme/audit'] } })
    expect(await ciMain(['unit', '--scope', 'affected', '--config', 'ci/other.json'], t.cli)).toBe(0)
    expect(t.configPaths).toEqual(['ci/other.json'])
    expect(t.runs[0]).toContain('@acme/audit')
  })

  test('a broken file names the path it was read from', async () => {
    const t = io({ config: { jobs: { static: ['**'] } } })
    expect(await ciMain(['plan', '--config', 'ci/other.json'], t.cli)).toBe(1)
    expect(t.err).toEqual(['ci/other.json: "static" is a core job and runs on its own'])
  })

  test('a file that does not exist is an error, not an empty config', async () => {
    const t = io({ config: null })
    expect(await ciMain(['plan'], t.cli)).toBe(1)
    expect(t.err).toEqual(['.github/ci/plan.json: the file does not exist'])
  })
})

describe('ci selection rules from the config', () => {
  test('a reader of a changed folder brings its unit group', async () => {
    const t = io({
      files: ['apps/api/src/app.ts'],
      config: {
        jobs: {},
        unitGroups: { admin: ['@acme/admin'] },
        readers: { 'apps/api/': ['@acme/admin'] },
      },
    })
    expect(await ciMain(['plan'], t.cli)).toBe(0)
    expect(JSON.parse(t.out[0]!)).toMatchObject({ scope: 'affected', unitGroups: ['admin', 'rest'] })
  })

  test('with no keys, a file under docs/ is a document and a root config selects every test', async () => {
    const docs = io({ files: ['docs/guide.md'], config: { jobs: {} } })
    await ciMain(['plan'], docs.cli)
    expect(JSON.parse(docs.out[0]!)).toMatchObject({ scope: 'none' })
    const root = io({ files: ['tsconfig.json'], config: { jobs: {} } })
    await ciMain(['plan'], root.cli)
    expect(JSON.parse(root.out[0]!)).toMatchObject({ scope: 'all' })
  })
})
