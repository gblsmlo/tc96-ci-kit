# tc96-ci-kit

Shared CI for the tc96 repositories: one place for the logic of every layer, so each project keeps only its own
rules and a short caller.

| Layer | Trigger | Blocks | Lives here | Lives in each project |
| --- | --- | --- | --- | --- |
| L0 Local hooks | commit, push | the author's machine | base Lefthook config | `lefthook.yml` with `remotes:`, `ci:*` scripts |
| L1 Pull request | push to a PR | merge, through `ci-ok` | reusable `pr.yml`, `setup` and `plan` actions | `.github/ci/plan.json`, a short `ci.yml` |
| L2 Merge queue | `merge_group` | merge | the same `pr.yml` | nothing extra |
| L3 Main and nightly | push to main, schedule | release | reusable `main.yml`, `nightly.yml` | the triggers |
| L4 Release | tag or promotion | production | reusable `release.yml` | release config |

Only the baseline tooling exists today. Each layer lands in its own pull request, in the order above, after the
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

## Versioning

Callers pin this repository by full commit SHA with the tag in a comment, and let Dependabot propose updates, so a
change here never breaks every project at once.

## Checks

`self-check` runs the baseline tests, `actionlint`, `zizmor` and the `ci-ok` action's own cases (passing, failed,
cancelled) on every pull request; `ci-ok` is the one check to require.

```bash
python3 -m unittest discover -s baseline -v
actionlint
zizmor --min-severity medium .github
```
