import { describe, expect, test } from 'bun:test'
import { ciMain, type CiIo, HEALTH_TITLE } from '../src'

type Setup = {
  gh?: ({ ok: boolean; stdout?: string; stderr?: string } | undefined)[]
  runCodes?: number[]
  env?: Record<string, string>
  version?: unknown
  githubOutput?: string
}

const ok = (stdout: unknown) => ({ ok: true, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout) })
const fail = (stderr: string) => ({ ok: false, stderr })

const io = ({
  gh = [],
  runCodes = [],
  env = { GITHUB_REPOSITORY: 'acme/app', GITHUB_SHA: 'abc123' },
  version = { version: '1.2.3' },
  githubOutput,
}: Setup) => {
  const out: string[] = []
  const err: string[] = []
  const runs: string[][] = []
  const calls: string[][] = []
  const outputs: string[] = []
  const cli: CiIo = {
    root: '/repo',
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    run: async (command) => {
      runs.push(command)
      return runCodes[runs.length - 1] ?? 0
    },
    changedFiles: async () => [],
    workspaces: async () => [],
    readConfig: async () => version,
    scripts: async () => [],
    githubOutput,
    appendOutput: async (_path, text) => {
      outputs.push(text)
    },
    exists: async () => false,
    gh: async (args) => {
      calls.push(args)
      const next = gh[calls.length - 1]
      return { ok: next?.ok ?? true, stdout: next?.stdout ?? '', stderr: next?.stderr ?? '' }
    },
    env,
  }
  return { cli, out, err, runs, calls, outputs }
}

const SINCE = ['changed-since', '--workflow', 'nightly.yml', '--branch', 'main', '--sha', 'abc123', '--github-output']

describe('ci changed-since', () => {
  test('asks for the last successful run of the workflow on the branch', async () => {
    const t = io({ gh: [ok({ workflow_runs: [] })], githubOutput: '/out' })
    await ciMain(SINCE, t.cli)
    expect(t.calls).toEqual([['api', 'repos/acme/app/actions/workflows/nightly.yml/runs?branch=main&status=success&per_page=1']])
  })

  test('changed when no run has succeeded yet', async () => {
    const t = io({ gh: [ok({ workflow_runs: [] })], githubOutput: '/out' })
    expect(await ciMain(SINCE, t.cli)).toBe(0)
    expect(t.outputs).toEqual(['changed=true\n'])
  })

  test('unchanged when the last green run is the same commit', async () => {
    const t = io({ gh: [ok({ workflow_runs: [{ head_sha: 'abc123' }] })], githubOutput: '/out' })
    expect(await ciMain(SINCE, t.cli)).toBe(0)
    expect(t.outputs).toEqual(['changed=false\n'])
  })

  test('changed when the last green run is another commit', async () => {
    const t = io({ gh: [ok({ workflow_runs: [{ head_sha: 'old999' }] })], githubOutput: '/out' })
    expect(await ciMain(SINCE, t.cli)).toBe(0)
    expect(t.outputs).toEqual(['changed=true\n'])
  })

  test('changed, with a warning, when gh fails', async () => {
    const t = io({ gh: [fail('HTTP 403')], githubOutput: '/out' })
    expect(await ciMain(SINCE, t.cli)).toBe(0)
    expect(t.outputs).toEqual(['changed=true\n'])
    expect(t.err[0]).toContain('warning')
    expect(t.err[0]).toContain('HTTP 403')
  })

  test('changed when the response is not JSON', async () => {
    const t = io({ gh: [ok('not json')], githubOutput: '/out' })
    expect(await ciMain(SINCE, t.cli)).toBe(0)
    expect(t.outputs).toEqual(['changed=true\n'])
  })

  test('needs the workflow, the branch and the sha', async () => {
    const t = io({})
    expect(await ciMain(['changed-since', '--branch', 'main'], t.cli)).toBe(1)
    expect(t.err[0]).toBe('missing --workflow, --sha')
  })

  test('needs GITHUB_REPOSITORY', async () => {
    const t = io({ env: {} })
    expect(await ciMain(SINCE, t.cli)).toBe(1)
    expect(t.calls).toEqual([])
  })

  test('--github-output needs GITHUB_OUTPUT', async () => {
    const t = io({ gh: [ok({ workflow_runs: [] })] })
    expect(await ciMain(SINCE, t.cli)).toBe(1)
  })
})

const LIST = ['issue', 'list', '--label', 'ci-red', '--state', 'open', '--json', 'number', '--limit', '1']
const health = (result: string) => ['main-health', '--result', result, '--label', 'ci-red', '--run-url', 'https://run/1']

describe('ci main-health', () => {
  test('failure with no open issue creates the label and the issue', async () => {
    const t = io({ gh: [ok([]), ok(''), ok('https://github.com/acme/app/issues/7\n')] })
    expect(await ciMain(health('failure'), t.cli)).toBe(0)
    expect(t.calls[0]).toEqual(LIST)
    expect(t.calls[1]).toEqual(['label', 'create', 'ci-red', '--color', 'B60205', '--force'])
    expect(t.calls[2]!.slice(0, 4)).toEqual(['issue', 'create', '--title', HEALTH_TITLE])
    expect(t.calls[2]![5]).toContain('abc123')
    expect(t.calls[2]![5]).toContain('https://run/1')
    expect(t.calls[2]!.slice(-2)).toEqual(['--label', 'ci-red'])
  })

  test('failure with an open issue only comments the run url', async () => {
    const t = io({ gh: [ok([{ number: 7 }]), ok('')] })
    expect(await ciMain(health('failure'), t.cli)).toBe(0)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]!.slice(0, 3)).toEqual(['issue', 'comment', '7'])
    expect(t.calls[1]![4]).toContain('https://run/1')
  })

  test('success with an open issue comments and closes it', async () => {
    const t = io({ gh: [ok([{ number: 7 }]), ok(''), ok('')] })
    expect(await ciMain(health('success'), t.cli)).toBe(0)
    expect(t.calls[1]!.slice(0, 3)).toEqual(['issue', 'comment', '7'])
    expect(t.calls[1]![4]).toBe('Green again at abc123 (https://run/1)')
    expect(t.calls[2]).toEqual(['issue', 'close', '7'])
  })

  test('success with no open issue does nothing', async () => {
    const t = io({ gh: [ok([])] })
    expect(await ciMain(health('success'), t.cli)).toBe(0)
    expect(t.calls).toHaveLength(1)
  })

  test.each(['cancelled', 'skipped'])('%s does nothing, not even a gh call', async (result) => {
    const t = io({})
    expect(await ciMain(health(result), t.cli)).toBe(0)
    expect(t.calls).toEqual([])
    expect(t.out[0]).toContain(result)
  })

  test('a gh failure fails the command', async () => {
    const t = io({ gh: [fail('HTTP 403')] })
    expect(await ciMain(health('failure'), t.cli)).toBe(1)
    expect(t.err[0]).toContain('HTTP 403')
  })

  test('an unknown result is refused', async () => {
    const t = io({})
    expect(await ciMain(health('weird'), t.cli)).toBe(1)
    expect(t.calls).toEqual([])
  })
})

const REL = ['release', '--github-output']
const GATE = ['api', 'repos/acme/app/commits/abc123/check-runs?check_name=ci-ok']
const green = ok({ check_runs: [{ status: 'completed', conclusion: 'success' }] })
const TAG = ['api', 'repos/acme/app/git/ref/tags/v1.2.3']
const NO_TAG = fail('gh: Not Found (HTTP 404)')

describe('ci release', () => {
  test('a tag already on the remote releases nothing', async () => {
    const t = io({ gh: [ok({ ref: 'refs/tags/v1.2.3' })], githubOutput: '/out' })
    expect(await ciMain(REL, t.cli)).toBe(0)
    expect(t.calls).toEqual([TAG])
    expect(t.outputs).toEqual(['released=false\ntag=v1.2.3\nversion=1.2.3\n'])
    expect(t.out[0]).toContain('nothing to release')
  })

  test('an error other than "not found" on the tag stops', async () => {
    const t = io({ gh: [fail('HTTP 500')] })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.calls).toHaveLength(1)
  })

  test('a green check releases the commit', async () => {
    const t = io({ gh: [NO_TAG, green, ok('')], githubOutput: '/out' })
    expect(await ciMain(REL, t.cli)).toBe(0)
    expect(t.calls[1]).toEqual(GATE)
    expect(t.calls[2]).toEqual(['release', 'create', 'v1.2.3', '--target', 'abc123', '--generate-notes', '--title', 'v1.2.3', '--latest'])
    expect(t.outputs).toEqual(['released=true\ntag=v1.2.3\nversion=1.2.3\n'])
  })

  test('uses --tag-prefix, --version-file and --sha', async () => {
    const t = io({ gh: [NO_TAG, green, ok('')], version: { version: '2.0.0' } })
    expect(await ciMain(['release', '--tag-prefix', 'app-', '--sha', 'def456', '--version-file', 'apps/api/package.json'], t.cli)).toBe(0)
    expect(t.calls[0]).toEqual(['api', 'repos/acme/app/git/ref/tags/app-2.0.0'])
    expect(t.calls[2]!.slice(0, 5)).toEqual(['release', 'create', 'app-2.0.0', '--target', 'def456'])
  })

  test('a pending check blocks the release', async () => {
    const t = io({ gh: [NO_TAG, ok({ check_runs: [{ status: 'in_progress', conclusion: null }] })] })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.err[0]).toContain('in_progress')
    expect(t.calls).toHaveLength(2)
  })

  test('a failed check blocks the release', async () => {
    const t = io({ gh: [NO_TAG, ok({ check_runs: [{ status: 'completed', conclusion: 'failure' }] })] })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.err[0]).toContain('failure')
  })

  test('a missing check blocks the release', async () => {
    const t = io({ gh: [NO_TAG, ok({ check_runs: [] })] })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.err[0]).toContain('no check run named ci-ok')
  })

  test('a gh error on the gate blocks the release', async () => {
    const t = io({ gh: [NO_TAG, fail('HTTP 500')] })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.calls).toHaveLength(2)
  })

  test('--check "" disables the gate', async () => {
    const t = io({ gh: [NO_TAG, ok('')] })
    expect(await ciMain(['release', '--check', ''], t.cli)).toBe(0)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]![0]).toBe('release')
  })

  test('--publish runs before the release', async () => {
    const t = io({ gh: [NO_TAG, green, ok('')] })
    expect(await ciMain(['release', '--publish', 'bun publish'], t.cli)).toBe(0)
    expect(t.runs).toEqual([['bash', '-c', 'bun publish']])
    expect(t.calls[2]![0]).toBe('release')
  })

  test('a failing --publish exits with its code and creates no release', async () => {
    const t = io({ runCodes: [7], gh: [NO_TAG, green] })
    expect(await ciMain(['release', '--publish', 'bun publish'], t.cli)).toBe(7)
    expect(t.calls).toHaveLength(2)
  })

  test('a failing gh release create fails the command', async () => {
    const t = io({ gh: [NO_TAG, green, fail('HTTP 422')], githubOutput: '/out' })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.outputs).toEqual([])
  })

  test('a version file without a version stops', async () => {
    const t = io({ version: {} })
    expect(await ciMain(REL, t.cli)).toBe(1)
    expect(t.calls).toEqual([])
  })

  test('writes no output without --github-output', async () => {
    const t = io({ gh: [ok({})] })
    expect(await ciMain(['release'], t.cli)).toBe(0)
    expect(t.outputs).toEqual([])
  })
})

describe('ci usage', () => {
  test('lists the layer commands', async () => {
    const t = io({})
    await ciMain(['nope'], t.cli)
    expect(t.err.join('\n')).toContain('changed-since')
    expect(t.err.join('\n')).toContain('main-health')
    expect(t.err.join('\n')).toContain('tc96-ci release')
  })
})
