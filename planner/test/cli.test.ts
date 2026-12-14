import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CliIo, DEFAULT_BASE, gitChangedFiles, main, readConfigFile, repositoryRoot, type Workspace } from '../src'

const git = (cwd: string, ...args: string[]) => {
  const proc = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
}

const created: string[] = []
afterAll(() => Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true }))))

const REPOSITORY_WIDE = ['@acme/audit']

const WORKSPACES: Workspace[] = [
  { dir: 'packages/core', name: '@acme/core' },
  { dir: 'apps/api', name: '@acme/api' },
]

const io = (files: string[] | { error: string }, exitCode = 0, config: unknown = { jobs: {}, repositoryWide: REPOSITORY_WIDE }) => {
  const out: string[] = []
  const err: string[] = []
  const runs: { command: string[]; cwd: string }[] = []
  const bases: string[] = []
  const configPaths: string[] = []
  const cli: CliIo = {
    root: '/repo',
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    run: async (command, cwd) => {
      runs.push({ command, cwd })
      return exitCode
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
  }
  return { cli, out, err, runs, bases, configPaths }
}

describe('main', () => {
  test('runs the test command of the touched workspace from the root, and returns its exit code', async () => {
    const { cli, runs, bases } = io(['packages/core/src/rules.ts'], 1)
    expect(await main([], cli)).toBe(1)
    expect(bases).toEqual([DEFAULT_BASE])
    expect(runs).toHaveLength(1)
    expect(runs[0]?.cwd).toBe('/repo')
    expect(runs[0]?.command.slice(0, 4)).toEqual(['bun', 'run', '--sequential', '--no-exit-on-error'])
    expect(runs[0]?.command).toContain('...@acme/core')
    for (const name of REPOSITORY_WIDE) expect(runs[0]?.command).toContain(name)
    expect(runs[0]?.command.at(-1)).toBe('test')
  })

  test('a root document alone runs nothing', async () => {
    const { cli, out, runs } = io(['AGENTS.md'])
    expect(await main([], cli)).toBe(0)
    expect(runs).toEqual([])
    expect(out).toContain('nothing to test')
  })

  test('--base changes the ref the change is measured against', async () => {
    const { cli, bases } = io([])
    await main(['--base', 'origin/main'], cli)
    expect(bases).toEqual(['origin/main'])
  })

  test('--dry-run prints the command and runs nothing', async () => {
    const { cli, out, runs } = io(['bunfig.toml'])
    expect(await main(['--dry-run'], cli)).toBe(0)
    expect(runs).toEqual([])
    expect(out).toContain('bun run --sequential --no-exit-on-error --filter * test')
  })

  test('with no change, runs nothing and exits 0', async () => {
    const { cli, out, runs } = io([])
    expect(await main([], cli)).toBe(0)
    expect(runs).toEqual([])
    expect(out).toContain('nothing to test')
  })

  test('exits 2 when git cannot list the change', async () => {
    const { cli, err, runs } = io({ error: "fatal: bad revision 'nope...HEAD'" })
    expect(await main(['--base', 'nope'], cli)).toBe(2)
    expect(runs).toEqual([])
    expect(err[0]).toContain('cannot list the change against nope')
  })

  test('exits 1 on an unknown argument or a --base without a value', async () => {
    expect(await main(['--changed'], io([]).cli)).toBe(1)
    expect(await main(['--base'], io([]).cli)).toBe(1)
  })
})

describe('main and the config file', () => {
  test('reads the rules from .github/ci/plan.json', async () => {
    const { cli, configPaths } = io(['apps/api/src/a.ts'], 0, { jobs: {} })
    await main(['--dry-run'], cli)
    expect(configPaths).toEqual(['.github/ci/plan.json'])
  })

  test('applies the readers of the config', async () => {
    const { cli, out } = io(['apps/api/src/a.ts'], 0, { jobs: {}, readers: { 'apps/api/': ['@acme/core'] } })
    await main(['--dry-run'], cli)
    expect(out.at(-1)).toBe('bun run --sequential --no-exit-on-error --filter ...@acme/api --filter @acme/core test')
  })

  test('uses the defaults when the file does not exist: docs/ is a document, a root config selects everything', async () => {
    const docs = io(['docs/a.md'], 0, null)
    expect(await main([], docs.cli)).toBe(0)
    expect(docs.out).toContain('nothing to test')
    const root = io(['tsconfig.json'], 0, null)
    await main(['--dry-run'], root.cli)
    expect(root.out).toContain('bun run --sequential --no-exit-on-error --filter * test')
  })

  test('exits 1 and names the file when the config is invalid', async () => {
    const { cli, err, runs } = io(['apps/api/src/a.ts'], 0, { jobs: [] })
    expect(await main([], cli)).toBe(1)
    expect(runs).toEqual([])
    expect(err).toEqual(['.github/ci/plan.json: "jobs" must map a job to its globs'])
  })
})

describe('readConfigFile', () => {
  test('parses the file, and returns undefined when it does not exist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
    created.push(dir)
    await mkdir(join(dir, '.github/ci'), { recursive: true })
    await writeFile(join(dir, '.github/ci/plan.json'), '{"jobs":{}}')
    expect(await readConfigFile(dir, '.github/ci/plan.json')).toEqual({ jobs: {} })
    expect(await readConfigFile(dir, '.github/ci/missing.json')).toBeUndefined()
  })
})

describe('repositoryRoot', () => {
  test('is the git top level from any folder inside the repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
    created.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    await mkdir(join(dir, 'packages/core/src'), { recursive: true })
    expect(repositoryRoot(join(dir, 'packages/core/src'))).toBe(await realpath(dir))
  })

  test('is the current folder outside a repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
    created.push(dir)
    expect(repositoryRoot(dir)).toBe(dir)
  })
})

describe('gitChangedFiles', () => {
  test('lists the commits after the base, the uncommitted edits and the untracked files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
    created.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    await writeFile(join(dir, 'kept.ts'), 'export {}\n')
    await writeFile(join(dir, 'edited.ts'), 'export {}\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'base')
    git(dir, 'switch', '-q', '-c', 'feature')
    await writeFile(join(dir, 'committed.ts'), 'export {}\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'change')
    await writeFile(join(dir, 'edited.ts'), 'export const x = 1\n')
    await writeFile(join(dir, 'untracked.ts'), 'export {}\n')

    expect(await gitChangedFiles('main', dir)).toEqual(['committed.ts', 'edited.ts', 'untracked.ts'])
  })

  test('returns the reason when the base does not exist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
    created.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base')

    const result = await gitChangedFiles('nope', dir)
    expect(Array.isArray(result)).toBe(false)
  })
})
