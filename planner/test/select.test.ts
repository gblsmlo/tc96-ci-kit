import { afterAll, describe, expect, test } from 'bun:test'
import {
  covers,
  DEFAULT_DOCUMENTS,
  ownerOf,
  readWorkspaces,
  selectWorkspaces,
  testCommand,
  testedWorkspaces,
  type Workspace,
} from '../src'
import { cleanup, makeDir, RULES, WORKSPACES, writeFiles } from './fixture'

afterAll(cleanup)

describe('ownerOf', () => {
  test('a file belongs to the workspace whose folder contains it', () => {
    expect(ownerOf('packages/core/src/contract.ts', WORKSPACES)?.name).toBe('@acme/core')
  })

  test('the deepest folder wins when two workspaces nest', () => {
    const nested = [...WORKSPACES, { dir: 'packages/core/fixtures', name: '@acme/core-fixtures' }]
    expect(ownerOf('packages/core/fixtures/a.ts', nested)?.name).toBe('@acme/core-fixtures')
  })

  test('a folder that only shares a prefix is not the owner', () => {
    expect(ownerOf('packages/core-extra/src/a.ts', WORKSPACES)).toBeUndefined()
  })

  test('a root file belongs to no workspace', () => {
    expect(ownerOf('bunfig.toml', WORKSPACES)).toBeUndefined()
  })
})

describe('covers', () => {
  test('a folder path covers what lies under it, a file path only itself', () => {
    expect(covers('apps/web/', 'apps/web/src/a.ts')).toBe(true)
    expect(covers('apps/web/', 'apps/web-extra/a.ts')).toBe(false)
    expect(covers('docs/a.md', 'docs/a.md')).toBe(true)
    expect(covers('docs/a.md', 'docs/a.md.bak')).toBe(false)
  })
})

describe('selectWorkspaces', () => {
  test('a changed workspace runs with its dependents, and the repository-wide workspaces run alone', () => {
    expect(
      selectWorkspaces(
        ['packages/helpers/src/dates.ts', 'packages/core/src/rules.ts', 'packages/core/test/rules.test.ts'],
        WORKSPACES,
        RULES,
      ),
    ).toEqual({ all: false, withDependents: ['@acme/core', '@acme/helpers'], alone: ['@acme/audit'] })
  })

  test('a change a workspace reads without depending on it runs that reader alone', () => {
    expect(selectWorkspaces(['apps/web/src/pages/login.astro'], WORKSPACES, RULES)).toEqual({
      all: false,
      withDependents: ['@acme/web'],
      alone: ['@acme/admin', '@acme/audit'],
    })
  })

  test('a reader that the change also touches runs once, with its dependents', () => {
    const selection = selectWorkspaces(['apps/web/src/a.ts', 'apps/admin/src/b.ts'], WORKSPACES, RULES)
    expect(selection).toMatchObject({ withDependents: ['@acme/admin', '@acme/web'] })
    expect(selection.all === false && selection.alone).not.toContain('@acme/admin')
  })

  test('a root config or the lockfile selects every workspace', () => {
    expect(selectWorkspaces(['packages/core/src/rules.ts', 'bun.lock'], WORKSPACES, RULES)).toEqual({ all: true })
    expect(selectWorkspaces(['bunfig.toml'], WORKSPACES, RULES)).toEqual({ all: true })
    expect(selectWorkspaces(['.oxlintrc.json'], WORKSPACES, RULES)).toEqual({ all: true })
  })

  test('a document alone selects nothing, at the root or in a folder outside every workspace', () => {
    expect(
      selectWorkspaces(['README.md', 'AGENTS.md', 'infra/AGENTS.md', 'docs/adr/0001-x.md'], WORKSPACES, RULES),
    ).toEqual({ all: false, withDependents: [], alone: [] })
  })

  test('a document a test reads selects only that test', () => {
    expect(selectWorkspaces(['docs/runbooks/onboarding.md'], WORKSPACES, RULES)).toEqual({
      all: false,
      withDependents: [],
      alone: ['@acme/seed'],
    })
  })

  test('no changed file selects nothing', () => {
    expect(selectWorkspaces([], WORKSPACES, RULES)).toEqual({ all: false, withDependents: [], alone: [] })
  })

  test('a repository with no repository-wide workspace adds none beside a changed workspace', () => {
    expect(
      selectWorkspaces(['packages/helpers/src/a.ts'], WORKSPACES, { ...RULES, repositoryWide: [] }),
    ).toEqual({ all: false, withDependents: ['@acme/helpers'], alone: [] })
  })

  test('the documents of the rules replace the defaults', () => {
    const rules = { ...RULES, documents: ['CHANGELOG.md', 'notes/'] }
    expect(selectWorkspaces(['CHANGELOG.md', 'notes/a.md'], WORKSPACES, rules)).toEqual({
      all: false,
      withDependents: [],
      alone: [],
    })
    expect(selectWorkspaces(['README.md'], WORKSPACES, rules)).toEqual({ all: true })
  })

  test('the default documents are the readme, the agents guide and docs/', () => {
    expect(DEFAULT_DOCUMENTS).toEqual(['README.md', 'AGENTS.md', 'docs/'])
  })
})

describe('testCommand', () => {
  test('runs the touched workspaces with their dependents and the readers alone, one at a time, past a failure', () => {
    expect(testCommand({ all: false, withDependents: ['@acme/core'], alone: ['@acme/audit'] })).toEqual([
      'bun',
      'run',
      '--sequential',
      '--no-exit-on-error',
      '--filter',
      '...@acme/core',
      '--filter',
      '@acme/audit',
      'test',
    ])
  })

  test('runs every workspace when the selection is all', () => {
    expect(testCommand({ all: true })).toEqual([
      'bun',
      'run',
      '--sequential',
      '--no-exit-on-error',
      '--filter',
      '*',
      'test',
    ])
  })

  test('never narrows a workspace with --changed', () => {
    const command = testCommand({ all: false, withDependents: ['@acme/core'], alone: [] })
    expect(command?.some((arg) => arg.startsWith('--changed'))).toBe(false)
  })

  test('has no command when nothing changed', () => {
    expect(testCommand({ all: false, withDependents: [], alone: [] })).toBeNull()
  })
})

describe('testedWorkspaces', () => {
  const GRAPH: Workspace[] = [
    { dir: 'packages/database', name: '@acme/database' },
    { dir: 'packages/core', name: '@acme/core', dependencies: ['@acme/database'] },
    { dir: 'apps/api', name: '@acme/api', dependencies: ['@acme/core'] },
    { dir: 'apps/admin', name: '@acme/admin', dependencies: ['@acme/api'] },
    { dir: 'apps/web', name: '@acme/web' },
  ]

  test('a touched workspace brings every workspace that depends on it, directly or not', () => {
    expect(testedWorkspaces({ all: false, withDependents: ['@acme/core'], alone: [] }, GRAPH)).toEqual([
      '@acme/admin',
      '@acme/api',
      '@acme/core',
    ])
  })

  test('a reader runs without its dependents', () => {
    expect(testedWorkspaces({ all: false, withDependents: [], alone: ['@acme/api'] }, GRAPH)).toEqual(['@acme/api'])
  })

  test('all tests every workspace, and nothing tests nothing', () => {
    expect(testedWorkspaces({ all: true }, GRAPH)).toHaveLength(GRAPH.length)
    expect(testedWorkspaces({ all: false, withDependents: [], alone: [] }, GRAPH)).toEqual([])
  })
})

describe('readWorkspaces', () => {
  const manifest = (name: string, dependencies: Record<string, string> = {}) =>
    JSON.stringify({ name, devDependencies: dependencies })

  const repository = async () => {
    const root = await makeDir()
    await writeFiles(root, {
      'package.json': JSON.stringify({ name: 'acme', workspaces: ['apps/*', 'packages/*'] }),
      'apps/web/package.json': manifest('@acme/web', { '@acme/core': 'workspace:*', zod: '^4.0.0' }),
      'apps/api/package.json': manifest('@acme/api', { '@acme/core': 'workspace:*' }),
      'packages/core/package.json': manifest('@acme/core'),
    })
    return root
  }

  test('finds every workspace the root lists, by folder and name, in folder order', async () => {
    expect((await readWorkspaces(await repository())).map(({ dir, name }) => ({ dir, name }))).toEqual([
      { dir: 'apps/api', name: '@acme/api' },
      { dir: 'apps/web', name: '@acme/web' },
      { dir: 'packages/core', name: '@acme/core' },
    ])
  })

  test('lists the workspaces each one depends on, by any dependency field, and nothing from the registry', async () => {
    const workspaces = await readWorkspaces(await repository())
    expect(workspaces.find(({ name }) => name === '@acme/web')?.dependencies).toEqual(['@acme/core'])
    expect(workspaces.find(({ name }) => name === '@acme/core')?.dependencies).toEqual([])
  })

  test('a root without workspaces has none', async () => {
    const root = await makeDir()
    await writeFiles(root, { 'package.json': JSON.stringify({ name: 'acme' }) })
    expect(await readWorkspaces(root)).toEqual([])
  })
})
