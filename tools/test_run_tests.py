# PURPOSE: Exercise offline selection, failure comparison and process limits without running seller tests.
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

if __package__:
    from . import run_tests as runner
else:
    import run_tests as runner


class OfflineRunnerTests(unittest.TestCase):
    def test_inventory_and_arguments(self):
        names = runner.select([])
        self.assertEqual(len(names), len(set(names)))
        self.assertFalse(set(names) & set(runner.MANUAL))
        for name in names:
            command = runner.command("node", name)
            flags = ["--unit"] if name in {"ozon-cluster-agg", "unit-economics"} else []
            self.assertEqual(command, ["node", "--import", "tsx", f"scripts/test-{name}.ts", *flags])

    def test_no_manual_or_arbitrary_commands(self):
        for name in (*runner.MANUAL, "../seed", "--live", "debug-ozon-perf-csv"):
            with self.assertRaises(ValueError):
                runner.select([name])
            with self.assertRaises(ValueError):
                runner.command("node", name)
        with self.assertRaises(ValueError):
            runner.select(["transfer-wb"] * 2)

    def test_changed_inventory_refused_before_any_execution(self):
        with patch.object(runner, "OFFLINE", runner.OFFLINE[1:]):
            with self.assertRaisesRegex(ValueError, "Unclassified"):
                runner.select(["transfer-wb"])
        with patch.object(runner, "OFFLINE", (*runner.OFFLINE, "not-on-disk")):
            with self.assertRaisesRegex(ValueError, "Missing"):
                runner.select([])

    def test_child_environment_is_allowlisted(self):
        inputs = dict(PATH="bin", NODE_OPTIONS="danger", database_url="private",
                      NEXTAUTH_SECRET="private", OPENAI_API_KEY="private", UNKNOWN="private")
        with patch.dict(os.environ, inputs, clear=True):
            env = runner.environment()
        self.assertEqual(env["PATH"], "bin")
        self.assertEqual(env["TSX_DISABLE_CACHE"], "1")
        self.assertNotIn("danger", env.values())
        self.assertNotIn("private", env.values())

    def test_pass_summaries_and_negative_case_headings(self):
        for line in ("OK: 16 cases", "OK · checks", "=== OK ===", "Transfer draft: 8 passed",
                     "Итого: 8 PASS, 0 FAIL", "## 8 PASS · 0 FAIL", "OK — 8/8 passed",
                     "✅ passed: 8, failed: 0", "=== Results: 8 passed, 0 failed ==="):
            output = ("# Error: invalid syntax\n  PASS  expected AssertionError\n" + line).encode()
            self.assertEqual(runner.classify(0, output), [], line)

    def test_missing_or_inconsistent_success_never_passes(self):
        for code, out in ((0, ""), (0, "0 passed, 0 failed"), (0, "✅ passed: 0, failed: 0"),
                          (0, "  PASS  1 passed case"), (0, "5 passed, 1 failed"),
                          (0, "  ✗ old\n1 passed, 0 failed"), (1, "1 passed, 0 failed")):
            self.assertTrue(runner.classify(code, out.encode()))

    def test_only_new_failure_in_a_red_file_is_printed(self):
        old = {"period-picker": runner.classify(1, b"FAIL  old\n0 passed, 1 failed")}
        now = {"period-picker": runner.classify(1, "FAIL  old\n✗ новое\n0 passed, 2 failed".encode())}
        base = runner.read_base(json.dumps(runner.snapshot(old)))
        with redirect_stdout(io.StringIO()) as log:
            self.assertEqual(runner.report(now, base), 1)
        self.assertNotIn("old", log.getvalue())
        self.assertIn("новое", log.getvalue())
        with redirect_stdout(io.StringIO()) as log:
            self.assertEqual(runner.report(old, base), 1)
            self.assertEqual(runner.report({"period-picker": []}, base), 0)
        self.assertNotIn("NEW FAIL", log.getvalue())

    def test_removed_or_incomplete_baseline_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "disappeared.*gone"):
            runner.read_base(json.dumps(runner.snapshot({"gone": []})))
        broken = runner.snapshot({"period-picker": [], "transfer-wb": []})
        del broken["failures"]["period-picker"]
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            runner.read_base(json.dumps(broken))
        for data in ("[]", "{}", '{"version":1,"selected":[],"failures":{}}'):
            with self.assertRaises(ValueError):
                runner.read_base(data)

    def test_bounded_diagnostics_and_private_snapshot(self):
        labels = ["api_key=private-value"] * (runner.MAX_SHOWN + 2)
        data = {"transfer-wb": labels}
        saved = json.dumps(runner.snapshot(data))
        self.assertNotIn("private-value", saved)
        with redirect_stdout(io.StringIO()) as log:
            self.assertEqual(runner.report(data, {}), 1)
        self.assertNotIn("private-value", log.getvalue())
        self.assertEqual(log.getvalue().count("FAIL transfer-wb"), runner.MAX_SHOWN)
        for path in ("report.json", ".local/../report.json", ".local/file.txt"):
            with self.assertRaises(ValueError):
                runner.local_file(path)

    def test_output_limit_and_timeout_kill_only_synthetic_children(self):
        def synthetic(code):
            args = [sys.executable, "-B", "-c", code]
            with patch.object(runner, "command", return_value=args):
                return runner.run("unused", "unused")

        with patch.object(runner, "MAX_OUTPUT", 32):
            self.assertEqual(synthetic("print('x' * 4096)"), ["output limit exceeded"])
        with patch.object(runner, "TIMEOUT", 0.2):
            self.assertEqual(synthetic("import time; time.sleep(5)"), ["timeout"])

    def test_listing_never_invokes_a_child(self):
        with patch.object(runner, "run") as child, redirect_stdout(io.StringIO()) as log:
            self.assertEqual(runner.main(["--list"]), 0)
            self.assertEqual(log.getvalue().splitlines(), list(runner.OFFLINE))
            child.assert_not_called()

    def test_failure_multiplicity_is_compared(self):
        base = runner.read_base(json.dumps(runner.snapshot({"period-picker": ["same"]})))
        with redirect_stdout(io.StringIO()) as log:
            self.assertEqual(runner.report({"period-picker": ["same", "same"]}, base), 1)
        self.assertEqual(log.getvalue().count("NEW FAIL"), 1)


if __name__ == "__main__":
    unittest.main()
