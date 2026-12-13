#!/usr/bin/env python3
"""Collect and summarize a repository's CI history, the "before" of every CI change.

    baseline.py collect <owner/repo> [--days 30] [--out DIR]
    baseline.py summarize DIR
"""
import argparse
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

RUN_FIELDS = "databaseId,workflowName,event,headBranch,status,conclusion,createdAt,startedAt,updatedAt,attempt"
PR_FIELDS = "number,state,isDraft,createdAt,mergedAt"
# GitHub returns at most 1000 results per run search, so busy repositories are read in small windows.
QUERY_CAP = 1000
DECIDED = ("success", "failure", "timed_out")


def gh_json(args):
    result = subprocess.run(["gh", *args], capture_output=True, text=True)
    if result.returncode != 0:
        sys.exit(f"gh {' '.join(args)} failed: {result.stderr.strip()}")
    return json.loads(result.stdout or "null")


def parse_time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def collect(repo, days, window_days, out):
    until = datetime.now(timezone.utc).date() + timedelta(days=1)
    since = until - timedelta(days=days + 1)
    default_branch = gh_json(["repo", "view", repo, "--json", "defaultBranchRef"])["defaultBranchRef"]["name"]

    runs = {}
    start = since
    while start < until:
        end = min(start + timedelta(days=window_days), until)
        page = gh_json(["run", "list", "-R", repo, "--limit", str(QUERY_CAP),
                        "--created", f"{start.isoformat()}..{end.isoformat()}", "--json", RUN_FIELDS])
        if len(page) >= QUERY_CAP:
            sys.exit(f"{repo}: {start}..{end} hit {QUERY_CAP} runs; rerun with a smaller --window")
        runs.update({run["databaseId"]: run for run in page})
        start = end

    prs = gh_json(["pr", "list", "-R", repo, "--state", "all", "--limit", str(QUERY_CAP),
                   "--search", f"created:>={since.isoformat()}", "--json", PR_FIELDS])
    if len(prs) >= QUERY_CAP:
        sys.exit(f"{repo}: {QUERY_CAP} pull requests or more; shorten --days")

    meta = {"repo": repo, "default_branch": default_branch, "since": since.isoformat(),
            "until": until.isoformat(), "collected_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    out.mkdir(parents=True, exist_ok=True)
    name = repo.replace("/", "_")
    (out / f"{name}.runs.json").write_text(json.dumps({"meta": meta, "runs": sorted(runs.values(), key=lambda r: r["createdAt"])}, indent=1))
    (out / f"{name}.prs.json").write_text(json.dumps({"meta": meta, "prs": prs}, indent=1))
    print(f"{repo}: {len(runs)} runs, {len(prs)} pull requests, {since}..{until}")


def percentile(values, p):
    ordered = sorted(values)
    return ordered[max(0, min(len(ordered) - 1, round(p / 100 * (len(ordered) - 1))))]


def share(part, whole):
    return round(100 * part / whole) if whole else None


def summarize_workflow(name, runs, default_branch):
    done = [r for r in runs if r["status"] == "completed"]
    decided = [r for r in done if r["conclusion"] in DECIDED]
    minutes = [(parse_time(r["updatedAt"]) - parse_time(r["startedAt"])).total_seconds() / 60 for r in decided]
    main = [r for r in decided if r["event"] == "push" and r["headBranch"] == default_branch]
    events = {}
    for r in runs:
        events[r["event"]] = events.get(r["event"], 0) + 1
    return {
        "workflow": name,
        "runs": len(runs),
        "events": dict(sorted(events.items())),
        "success_pct": share(sum(r["conclusion"] == "success" for r in decided), len(decided)),
        "failed": sum(r["conclusion"] in ("failure", "timed_out") for r in done),
        "cancelled": sum(r["conclusion"] == "cancelled" for r in done),
        "skipped": sum(r["conclusion"] == "skipped" for r in done),
        "reruns": sum((r.get("attempt") or 1) > 1 for r in runs),
        "p50_min": round(percentile(minutes, 50), 1) if minutes else None,
        "p90_min": round(percentile(minutes, 90), 1) if minutes else None,
        "run_minutes": round(sum(minutes)),
        "main_push_runs": len(main),
        "main_push_green_pct": share(sum(r["conclusion"] == "success" for r in main), len(main)),
    }


def summarize_prs(prs, days):
    merged = [p for p in prs if p.get("mergedAt")]
    hours = [(parse_time(p["mergedAt"]) - parse_time(p["createdAt"])).total_seconds() / 3600 for p in merged]
    return {
        "opened": len(prs),
        "merged": len(merged),
        "merged_per_day": round(len(merged) / days, 1),
        "open_to_merge_p50_h": round(percentile(hours, 50), 1) if hours else None,
        "open_to_merge_p90_h": round(percentile(hours, 90), 1) if hours else None,
    }


def summarize(folder):
    summary = {}
    for runs_file in sorted(folder.glob("*.runs.json")):
        data = json.loads(runs_file.read_text())
        meta, runs = data["meta"], data["runs"]
        prs_file = runs_file.with_name(runs_file.name.replace(".runs.json", ".prs.json"))
        prs = json.loads(prs_file.read_text())["prs"] if prs_file.exists() else []
        days = (datetime.fromisoformat(meta["until"]) - datetime.fromisoformat(meta["since"])).days
        by_workflow = {}
        for run in runs:
            by_workflow.setdefault(run["workflowName"], []).append(run)
        workflows = [summarize_workflow(name, rs, meta["default_branch"])
                     for name, rs in sorted(by_workflow.items(), key=lambda item: -len(item[1]))]
        summary[meta["repo"]] = {"meta": meta, "runs": len(runs), "pull_requests": summarize_prs(prs, days), "workflows": workflows}
    (folder / "summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False))
    for repo, item in summary.items():
        pr = item["pull_requests"]
        print(f"\n## {repo} ({item['meta']['since']}..{item['meta']['until']})")
        print(f"{item['runs']} runs · {pr['merged']} PRs merged ({pr['merged_per_day']}/day) · open→merge p50 {pr['open_to_merge_p50_h']} h\n")
        print("| Workflow | Runs | Success | Failed | Cancelled | Skipped | p50 min | p90 min | Run min | Main green |")
        print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for w in item["workflows"]:
            main = f"{w['main_push_green_pct']}% of {w['main_push_runs']}" if w["main_push_runs"] else "—"
            success = "—" if w["success_pct"] is None else f"{w['success_pct']}%"
            p50, p90 = ("—" if v is None else v for v in (w["p50_min"], w["p90_min"]))
            print(f"| {w['workflow']} | {w['runs']} | {success} | {w['failed']} | {w['cancelled']} | {w['skipped']} "
                  f"| {p50} | {p90} | {w['run_minutes']} | {main} |")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    c = sub.add_parser("collect")
    c.add_argument("repo")
    c.add_argument("--days", type=int, default=30)
    c.add_argument("--window", type=int, default=3, help="days per run query")
    c.add_argument("--out", type=Path, default=Path("baseline-data"))
    s = sub.add_parser("summarize")
    s.add_argument("folder", type=Path)
    args = parser.parse_args()
    if args.command == "collect":
        collect(args.repo, args.days, args.window, args.out)
    else:
        summarize(args.folder)


if __name__ == "__main__":
    main()
