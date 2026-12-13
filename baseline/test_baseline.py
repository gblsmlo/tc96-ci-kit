import json
import tempfile
import unittest
from pathlib import Path

import baseline


def run(**overrides):
    item = {"databaseId": 1, "workflowName": "ci", "event": "pull_request", "headBranch": "feat/x",
            "status": "completed", "conclusion": "success", "attempt": 1,
            "createdAt": "2026-12-01T10:00:00Z", "startedAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:04:00Z"}
    item.update(overrides)
    return item


class SummarizeWorkflowTest(unittest.TestCase):
    def test_success_rate_ignores_cancelled_and_skipped(self):
        runs = [run(), run(conclusion="failure"), run(conclusion="cancelled"), run(conclusion="skipped")]
        result = baseline.summarize_workflow("ci", runs, "main")
        self.assertEqual(result["success_pct"], 50)
        self.assertEqual((result["failed"], result["cancelled"], result["skipped"]), (1, 1, 1))

    def test_durations_come_from_decided_runs_only(self):
        runs = [run(updatedAt="2026-12-01T10:02:00Z"), run(updatedAt="2026-12-01T10:10:00Z"),
                run(conclusion="cancelled", updatedAt="2026-12-01T11:00:00Z")]
        result = baseline.summarize_workflow("ci", runs, "main")
        self.assertEqual((result["p50_min"], result["p90_min"], result["run_minutes"]), (2.0, 10.0, 12))

    def test_main_green_counts_pushes_to_the_default_branch(self):
        runs = [run(event="push", headBranch="trunk"), run(event="push", headBranch="trunk", conclusion="failure"),
                run(event="push", headBranch="other")]
        result = baseline.summarize_workflow("ci", runs, "trunk")
        self.assertEqual((result["main_push_runs"], result["main_push_green_pct"]), (2, 50))

    def test_workflow_without_decided_runs_has_no_rate(self):
        result = baseline.summarize_workflow("e2e", [run(conclusion="skipped")], "main")
        self.assertIsNone(result["success_pct"])
        self.assertIsNone(result["p50_min"])

    def test_reruns_count_attempts_above_one(self):
        result = baseline.summarize_workflow("ci", [run(attempt=2), run(attempt=None)], "main")
        self.assertEqual(result["reruns"], 1)


class SummarizePrsTest(unittest.TestCase):
    def test_merged_per_day_and_time_to_merge(self):
        prs = [{"createdAt": "2026-12-01T10:00:00Z", "mergedAt": "2026-12-01T11:00:00Z"},
               {"createdAt": "2026-12-01T10:00:00Z", "mergedAt": "2026-12-01T13:00:00Z"},
               {"createdAt": "2026-12-01T10:00:00Z", "mergedAt": None}]
        result = baseline.summarize_prs(prs, days=2)
        self.assertEqual((result["opened"], result["merged"], result["merged_per_day"]), (3, 2, 1.0))
        self.assertEqual((result["open_to_merge_p50_h"], result["open_to_merge_p90_h"]), (1.0, 3.0))


class SummarizeFolderTest(unittest.TestCase):
    def test_writes_summary_per_repository(self):
        meta = {"repo": "o/r", "default_branch": "main", "since": "2026-11-01", "until": "2026-12-01",
                "collected_at": "2026-12-01T00:00:00+00:00"}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "o_r.runs.json").write_text(json.dumps({"meta": meta, "runs": [run(), run(workflowName="e2e")]}))
            (path / "o_r.prs.json").write_text(json.dumps({"meta": meta, "prs": []}))
            baseline.summarize(path)
            summary = json.loads((path / "summary.json").read_text())
        self.assertEqual(summary["o/r"]["runs"], 2)
        self.assertEqual([w["workflow"] for w in summary["o/r"]["workflows"]], ["ci", "e2e"])
        self.assertEqual(summary["o/r"]["pull_requests"]["merged_per_day"], 0.0)


if __name__ == "__main__":
    unittest.main()
