import { type OutputIo, writeOutputs } from './outputs'

export type GhResult = { ok: boolean; stdout: string; stderr: string }

export type LayerIo = OutputIo & {
  root: string
  log: (line: string) => void
  run: (command: string[], cwd: string) => Promise<number>
  /** The parsed JSON of the file at `path` under `root`, or `undefined` when it does not exist. */
  readConfig: (root: string, path: string) => Promise<unknown>
  gh: (args: string[]) => Promise<GhResult>
  env: Record<string, string | undefined>
}

export type LayerArgs = { values: Record<string, string | undefined>; githubOutput: boolean }

export const LAYER_FLAGS = [
  '--workflow',
  '--branch',
  '--sha',
  '--result',
  '--label',
  '--run-url',
  '--version-file',
  '--tag-prefix',
  '--check',
  '--publish',
] as const

const need = (args: LayerArgs, flags: string[], io: LayerIo): string[] | undefined => {
  const missing = flags.filter((flag) => !args.values[flag])
  if (missing.length === 0) return flags.map((flag) => args.values[flag]!)
  io.error(`missing ${missing.map((flag) => `--${flag}`).join(', ')}`)
  return undefined
}

const repository = (io: LayerIo): string | undefined => {
  const repo = io.env.GITHUB_REPOSITORY
  if (!repo) io.error('GITHUB_REPOSITORY is not set')
  return repo
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined

export const changedSince = async (args: LayerArgs, io: LayerIo): Promise<number> => {
  const flags = need(args, ['workflow', 'branch', 'sha'], io)
  const repo = repository(io)
  if (!flags || !repo) return 1
  const [workflow, branch, sha] = flags as [string, string, string]
  const query = `branch=${encodeURIComponent(branch)}&status=success&per_page=1`
  const result = await io.gh(['api', `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`])
  const runs = result.ok ? field(parseJson(result.stdout), 'workflow_runs') : undefined
  let changed = true
  if (!Array.isArray(runs)) {
    io.error(`warning: cannot read the last successful run of ${workflow}: ${result.stderr || 'unexpected response'}; running`)
  } else if (runs.length === 0) {
    io.log(`no successful run of ${workflow} on ${branch} yet`)
  } else {
    const last = field(runs[0], 'head_sha')
    changed = last !== sha
    io.log(changed ? `${branch} moved: last green ${String(last)}, now ${sha}` : `${branch} unchanged since the last green run (${sha})`)
  }
  return args.githubOutput ? writeOutputs(io, { changed }) : 0
}

const RESULTS = ['success', 'failure', 'cancelled', 'skipped']
export const HEALTH_TITLE = 'Default branch CI is red'

const ghOrFail = async (io: LayerIo, args: string[]): Promise<GhResult | undefined> => {
  const result = await io.gh(args)
  if (result.ok) return result
  io.error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr}`)
  return undefined
}

export const mainHealth = async (args: LayerArgs, io: LayerIo): Promise<number> => {
  const result = args.values.result
  if (!result || !RESULTS.includes(result)) {
    io.error(`--result must be one of ${RESULTS.join(', ')}`)
    return 1
  }
  if (result === 'cancelled' || result === 'skipped') {
    io.log(`CI ${result}: the tracking issue is left as it is`)
    return 0
  }
  const label = args.values.label
  if (!label) {
    io.error('missing --label')
    return 1
  }
  const sha = io.env.GITHUB_SHA ?? 'unknown commit'
  const url = args.values['run-url']
  const listed = await ghOrFail(io, ['issue', 'list', '--label', label, '--state', 'open', '--json', 'number', '--limit', '1'])
  if (!listed) return 1
  const number = field((parseJson(listed.stdout) as unknown[] | undefined)?.[0], 'number')
  const open = typeof number === 'number' ? String(number) : undefined
  if (result === 'success') {
    if (!open) {
      io.log('green, and no open tracking issue')
      return 0
    }
    const comment = await ghOrFail(io, ['issue', 'comment', open, '--body', `Green again at ${sha}${url ? ` (${url})` : ''}`])
    const closed = comment && (await ghOrFail(io, ['issue', 'close', open]))
    io.log(closed ? `closed issue #${open}` : `could not close issue #${open}`)
    return closed ? 0 : 1
  }
  if (open) {
    const comment = await ghOrFail(io, ['issue', 'comment', open, '--body', `Still red at ${sha}${url ? `: ${url}` : ''}`])
    return comment ? 0 : 1
  }
  const body = `CI of the default branch failed at ${sha}.${url ? `\n\nRun: ${url}` : ''}\n\nThis issue closes itself when CI is green again.`
  const made =
    (await ghOrFail(io, ['label', 'create', label, '--color', 'B60205', '--force'])) &&
    (await ghOrFail(io, ['issue', 'create', '--title', HEALTH_TITLE, '--body', body, '--label', label]))
  if (made) io.log(`opened ${made.stdout.trim()}`)
  return made ? 0 : 1
}

export const release = async (args: LayerArgs, io: LayerIo): Promise<number> => {
  const versionFile = args.values['version-file'] ?? 'package.json'
  const prefix = args.values['tag-prefix'] ?? 'v'
  const check = args.values.check ?? 'ci-ok'
  const sha = args.values.sha ?? io.env.GITHUB_SHA
  const repo = repository(io)
  if (!sha) {
    io.error('missing --sha (GITHUB_SHA is not set)')
    return 1
  }
  if (!repo) return 1
  const version = field(await io.readConfig(io.root, versionFile), 'version')
  if (typeof version !== 'string' || version === '') {
    io.error(`${versionFile}: no "version" string`)
    return 1
  }
  const tag = `${prefix}${version}`
  const done = (released: boolean) => (args.githubOutput ? writeOutputs(io, { released, tag, version }) : 0)

  // Not `git ls-remote`: with `persist-credentials: false` it cannot read the tags of a private repository.
  const existing = await io.gh(['api', `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`])
  if (existing.ok) {
    io.log(`${tag} is already on the remote: nothing to release`)
    return done(false)
  }
  if (!/404|not found/i.test(existing.stderr)) {
    io.error(`cannot read the tag ${tag}: ${existing.stderr}`)
    return 1
  }

  if (check === '') {
    io.log('release gate disabled (--check is empty)')
  } else {
    const gate = await io.gh(['api', `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(check)}`])
    if (!gate.ok) {
      io.error(`cannot read the check runs of ${sha}: ${gate.stderr}`)
      return 1
    }
    const run = (field(parseJson(gate.stdout), 'check_runs') as unknown[] | undefined)?.[0]
    if (run === undefined) {
      io.error(`release blocked: no check run named ${check} on ${sha}`)
      return 1
    }
    const [status, conclusion] = [field(run, 'status'), field(run, 'conclusion')]
    if (status !== 'completed') {
      io.error(`release blocked: ${check} on ${sha} is ${String(status)}, not completed`)
      return 1
    }
    if (conclusion !== 'success') {
      io.error(`release blocked: ${check} on ${sha} concluded ${String(conclusion)}`)
      return 1
    }
  }

  const publish = args.values.publish
  if (publish) {
    const code = await io.run(['bash', '-c', publish], io.root)
    if (code !== 0) {
      io.error(`publish command failed (exit ${code}); no release created`)
      return code
    }
  }

  const created = await io.gh(['release', 'create', tag, '--target', sha, '--generate-notes', '--title', tag, '--latest'])
  if (!created.ok) {
    io.error(`gh release create failed: ${created.stderr}`)
    return 1
  }
  io.log(`released ${tag}`)
  return done(true)
}
