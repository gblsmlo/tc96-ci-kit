import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_DOCUMENTS, type SelectionRules, type Workspace } from '../src'

export const WORKSPACES: Workspace[] = [
  { dir: 'apps/admin', name: '@acme/admin', dependencies: ['@acme/api'] },
  { dir: 'apps/api', name: '@acme/api', dependencies: ['@acme/core'] },
  { dir: 'apps/web', name: '@acme/web' },
  { dir: 'packages/core', name: '@acme/core', dependencies: ['@acme/database'] },
  { dir: 'packages/database', name: '@acme/database' },
  { dir: 'packages/helpers', name: '@acme/helpers' },
  { dir: 'tools/audit', name: '@acme/audit' },
  { dir: 'tools/seed', name: '@acme/seed' },
]

export const RULES: SelectionRules = {
  documents: DEFAULT_DOCUMENTS,
  readers: {
    'apps/web/': ['@acme/admin'],
    'docs/runbooks/onboarding.md': ['@acme/seed'],
  },
  repositoryWide: ['@acme/audit'],
}

const created: string[] = []

export const cleanup = () => Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })))

export const makeDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'tc96-planner-'))
  created.push(dir)
  return dir
}

export const writeFiles = async (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
}

export const git = (cwd: string, ...args: string[]) => {
  const proc = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
}
