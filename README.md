# tc96-ci-kit

Shared CI for the tc96 repositories: one place for the logic of every layer, so each project keeps only its own
rules and a short caller.

| Layer | Trigger | Blocks | Lives here | Lives in each project |
| --- | --- | --- | --- | --- |
| L0 Local hooks | commit, push | the author's machine | `hooks/lefthook.yml`, `tc96-affected --exclude` | `lefthook.yml` with `extends`, the `ci:*` scripts |
| L1 Pull request | push to a PR | merge, through `ci-ok` | reusable `pr.yml`, `setup` action, `actions/plan` and the planner | `.github/ci/plan.json`, a short `ci.yml` |
| L2 Merge queue | `merge_group` | merge | the same `pr.yml` | nothing extra |
| L3 Main and nightly | push to main, schedule | release | reusable `main.yml`, `nightly.yml` | the triggers |
| L4 Release | tag or promotion | production | reusable `release.yml` | release config |

L0 and the L1 planner and actions exist today; `pr.yml` and the later layers do not yet. Each layer lands in its own pull request, in the order above, after the
project it serves has a green default branch.

## `ci-ok`

The aggregator every layer ends with. It fails unless each needed job succeeded or was skipped, names the jobs that
did not, and writes every job's result to the step summary. Skipped counts as passing because a job skipped by its
`if:` must not block a merge, while a workflow skipped by `paths:` would leave a required check pending forever.

```yaml
  ci-ok:
    if: always()
    needs: [static, unit]
    runs-on: ubuntu-latest
    steps:
      - uses: gblsmlo/tc96-ci-kit/actions/ci-ok@<sha> # <tag>
        with:
          needs: ${{ toJSON(needs) }}
```

## Why it is public

The callers belong to two owners and one of them is public. GitHub shares a private repository's workflows only with
private repositories of the same owner, and a public repository cannot call a private workflow
([docs](https://docs.github.com/en/actions/how-tos/reuse-automations/share-across-private-repositories)). So this
repository holds logic only: no secret, and no data collected from a private repository.

## Baseline

Every CI change is measured against the numbers taken before it.

```bash
python3 baseline/baseline.py collect <owner/repo> --days 30 --out baseline-data
python3 baseline/baseline.py summarize baseline-data
```

`collect` reads runs in 3-day windows (`--window`) because GitHub returns at most 1000 runs per query, and stops
with an error instead of saving a truncated window. `summarize` writes `summary.json` and prints one table per
repository: runs, success rate, failures, cancellations, skips, p50 and p90 minutes, summed run minutes and how often
a push to the default branch was green. Durations go from a run's start to its last update; they are not billed
minutes.

`baseline-data/` is ignored here. Keep each project's summary in that project, next to its CI.

## Planner

`planner/` decides which jobs a change runs and which tests it needs, so a project keeps only its rules in
`.github/ci/plan.json`. On a pull request it checks the format only for a draft or a change made of documents, scopes
the unit tests to the workspaces the change touches, their dependents and the workspaces that read the change, and runs
everything for a file outside every workspace (the lockfile, a root config). A push, a schedule or a manual run runs
every job. It assumes a Bun workspaces monorepo and uses only Bun and Node built-ins.

The config keys:

- `jobs`: repository job name to the globs that run it. Required.
- `unlabeled`: the jobs of `jobs` a pull request without the `ci` label still runs.
- `unitGroups`: group name to workspace names; the unit tests run as one job per group, the rest in `rest`.
- `shards`: unit group name to the number of CI jobs (2 to 20) its test files are split across. Not for `rest`.
- `timings`: sharded group name to the path, from the repository root, of its committed timings file.
- `onDemand`: jobs that run only when asked, each gated by its globs on a pull request.
- `skip`: `label` and `unless`, the label that skips the build and tests unless a changed file matches `unless`.
- `documents`: paths only people read, so a change to them alone tests nothing. A folder ends in `/`; a bare name
  matches that file anywhere outside a workspace. Default `["README.md", "AGENTS.md", "docs/"]`.
- `readers`: path to the workspaces whose tests read it without depending on its workspace. Default `{}`.
- `repositoryWide`: workspaces whose tests read every other workspace; they run whenever a workspace changes. Default
  `[]`.
- `rootRunners`: workspace name to why its tests run from the repository root. Selection does not use it; it is kept
  for a project's own test that every path a test reads is covered.

```json
{
  "jobs": { "db": ["packages/database/**"], "workflows": [".github/**"] },
  "unlabeled": ["workflows"],
  "unitGroups": { "api": ["@acme/api"] },
  "shards": { "api": 3 },
  "timings": { "api": ".github/ci/timings/api.json" },
  "skip": { "label": "skip-ci", "unless": ["bun.lock", "**/package.json"] },
  "documents": ["README.md", "docs/", "CHANGELOG.md"],
  "readers": { "apps/web/": ["@acme/admin"], "docs/runbooks/onboarding.md": ["@acme/seed"] },
  "repositoryWide": ["@acme/audit"]
}
```

Two bins, both run from anywhere inside the repository (the root is the git top level):

- `tc96-ci plan|unit|timings|local|match`: the CI entry. `plan` prints the jobs, the unit scope, the unit groups and the
  unit matrix, and with `--github-output` writes them as the `jobs`, `scope`, `unit_groups` and `unit_matrix` step
  outputs; `--config <path>` reads another file.
- `tc96-affected [--base <ref>] [--exclude <workspace>]... [--dry-run]`: the tests of what the branch affects, with the
  same rules. `--exclude` leaves a slow workspace to CI: it is dropped after the selection, and the summary says
  `excluding <name> (left to CI)`. The command then lists the tested workspaces one `--filter <name>` each, because
  `--filter '...<name>'` would pull an excluded dependent back in; a dependent of an excluded workspace the change
  touched is still tested. When nothing is left it prints so and exits 0. An unknown name exits 2 and lists the valid
  ones.

A project installs it as a dev dependency, pinned by commit:

```json
{ "devDependencies": { "@tc96/ci-kit": "github:gblsmlo/tc96-ci-kit#<sha>" } }
```

`actions/plan` runs the plan in a workflow. It needs Bun on PATH and a checkout with `fetch-depth: 0`, and no
`bun install`.

```yaml
  plan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    outputs:
      jobs: ${{ steps.plan.outputs.jobs }}
      scope: ${{ steps.plan.outputs.scope }}
      unit_groups: ${{ steps.plan.outputs.unit_groups }}
      unit_matrix: ${{ steps.plan.outputs.unit_matrix }}
    steps:
      - uses: actions/checkout@<sha> # <tag>
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: oven-sh/setup-bun@<sha> # <tag>
      - id: plan
        uses: gblsmlo/tc96-ci-kit/actions/plan@<sha> # <tag>

  unit:
    needs: plan
    if: contains(fromJSON(needs.plan.outputs.jobs), 'unit')
    # ...
```

### Sharding a unit group

One large workspace can decide the CI time. With `shards`, the planner splits its group into N jobs, and `bun test`
runs one subset of the workspace's files in each. A sharded group holds exactly one workspace: Bun drops `--shard` under
`bun run --sequential`, and a timings file is keyed by one workspace's file paths. `unit_matrix` lists the unit jobs in the order of `unit_groups`: one
`{ "group", "shard", "name" }` per unsharded group (`shard` is empty), and `1/N` to `N/N` for a sharded one.

```yaml
  unit:
    needs: plan
    if: contains(fromJSON(needs.plan.outputs.jobs), 'unit')
    strategy:
      fail-fast: false
      matrix:
        include: ${{ fromJSON(needs.plan.outputs.unit_matrix) }}
    name: unit (${{ matrix.name }})
    runs-on: ubuntu-latest
    steps:
      # checkout, setup-bun, bun install
      - run: bun run ci:unit --scope "$SCOPE" --group "$GROUP" ${SHARD:+--shard "$SHARD"}
        env:
          SCOPE: ${{ needs.plan.outputs.scope }}
          GROUP: ${{ matrix.group }}
          SHARD: ${{ matrix.shard }}
```

`tc96-ci unit --group <name> --shard K/N` passes `--shard=K/N` to the group's `test` script and, when the group has
`timings`, `--timings=<absolute path>`. N must be the group's configured count. If the timings file does not exist it
warns and runs without it, and Bun splits by file count. `tc96-ci local` runs each group once, unsharded.

The timings file balances the shards by the duration of each test file. Every shard of a run must read the same file:
with different files the shards partition differently, and a test file runs twice or never. That is why it is a
committed file and not a cache, which two jobs can restore at different versions. Refresh it with
`tc96-ci timings --group <name>`: it runs the group's tests unsharded at scope `all` and has Bun write the file
(`--update-timings`); commit the result. It exits 1 for a group with no `timings` path.

## Local hooks (L0)

`hooks/lefthook.yml` is the base [Lefthook](https://lefthook.dev) config. A project extends it from the installed
package, so the hooks are pinned by the same commit as the planner.

- On commit: `ci:staged`, and the files it fixes are staged again (`stage_fixed`).
- On push: `ci:static`, then `ci:affected`. The push hooks run one after the other, so a failed static check stops the
  tests.

The base file only calls the project's own root scripts, the way the CI jobs call `ci:<job>`. A project defines three:

```json
{
  "scripts": {
    "prepare": "lefthook install",
    "ci:staged": "biome check --write --staged --no-errors-on-unmatched",
    "ci:static": "bun run lint && bunx tsc --noEmit",
    "ci:affected": "tc96-affected --base origin/main --exclude @acme/api"
  }
}
```

Install it with `lefthook` as a dev dependency, a `lefthook.yml` that extends the base, and the `prepare` script above
(it installs the hooks on `bun install`):

```yaml
extends:
  - node_modules/@tc96/ci-kit/hooks/lefthook.yml
```

Skip the hooks with `LEFTHOOK=0 git commit`, or `git commit --no-verify` and `git push --no-verify`. A repository with
`core.hooksPath` set needs `lefthook install --force`, because Lefthook refuses a custom hooks path otherwise.

## Versioning

Callers pin this repository by full commit SHA with the tag in a comment, and let Dependabot propose updates, so a
change here never breaks every project at once.

## Checks

`self-check` runs the baseline tests, the planner's tests and type check, `actionlint`, `zizmor` and the `ci-ok` action's own cases (passing, failed,
cancelled) on every pull request; `ci-ok` is the one check to require.

```bash
python3 -m unittest discover -s baseline -v
bun test && bunx tsc --noEmit
actionlint
zizmor --min-severity medium .github actions
```
