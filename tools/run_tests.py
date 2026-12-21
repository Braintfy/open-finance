# PURPOSE: Run reviewed offline TypeScript checks in separate processes and compare failure IDs.
"""python -X utf8 tools/run_tests.py [short-name ...] [--jobs 4] [--save .local/before.json]"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OFFLINE = tuple("""
analytics-abc analytics-ads analytics-formulas analytics-insights analytics-overview analytics-period
analytics-perf-sync analytics-products analytics-stock ozon-finance-reports ozon-job
block-import-export block-period blockgrid-responsive cashflow-kpi custom-data-formulas
decimal-resolution fill-handle formula-pick-mode kpi-grid-config metrics-allocate
metrics-formulas metrics-lines metrics-period metrics-resolve-link metrics-tax metrics-tax-profile
my-store-compute ozon-accruals-map ozon-ai-insights-parse ozon-analytics ozon-analytics-window
ozon-cluster-agg ozon-fbs-stocks-map ozon-import-mapping ozon-last-sync ozon-orders-map
market-read ozon-export-archive ozon-export-catalog ozon-export-certificates ozon-export-csv ozon-export-history ozon-export-jobs ozon-export-media ozon-export-products
ozon-export-reviews ozon-export-site
ozon-perf-campaigns ozon-perf-client ozon-perf-expense ozon-perf-period ozon-realization-map
ozon-sales ozon-sync-diff ozon-sync-incremental ozon-sync-presets ozon-upsert page-period-context
period-panel-visibility period-picker prompt-resolver sheet-fill sheet-import-export source-binding
site-stock source-context stock-cost-series stock-costing stock-doc-plan stock-matching stock-money stock-replay
stock-ozon stock-sales-import transfer-credentials transfer-draft transfer-ozon transfer-planner transfer-wb
transfer-workflow unit-economics unit-tabs-crud virtual-sources vision-router vless-parse
workspace-templates yandex-calc
""".split())
# These diagnostics require seller accounts, Postgres or a private bank statement.
MANUAL = ("ozon-realization", "ozon-warehouse-stocks", "tinkoff-import")
# Without this flag cluster-agg reads Postgres and unit-economics searches for seller files.
UNIT_ONLY = {"ozon-cluster-agg", "unit-economics"}
TIMEOUT = 90
MAX_OUTPUT = 256 * 1024
MAX_FAILURES = 256
MAX_SHOWN = 20


def select(names: list[str]) -> list[str]:
    scripts = ROOT / "scripts"
    expected = {f"test-{name}.ts" for name in OFFLINE + MANUAL}
    if len(expected) != len(OFFLINE) + len(MANUAL):
        raise ValueError("Duplicate or conflicting test classification")
    found = {p.name for p in scripts.glob("test-*") if p.is_file() or p.is_symlink()}
    if found != expected:
        missing, extra = sorted(expected - found), sorted(found - expected)
        raise ValueError(f"Review script inventory. Missing: {missing[:10]}. Unclassified: {extra[:10]}")
    if any((scripts / file).is_symlink() for file in expected):
        raise ValueError("Refusing linked test scripts")
    if len(set(names)) != len(names) or not set(names).issubset(OFFLINE):
        raise ValueError("Use distinct offline short names from --list. Manual tests are excluded.")
    return names or list(OFFLINE)


def environment() -> dict[str, str]:
    # Pass only OS and toolchain paths. Never inherit application credentials or loader options.
    keep = {"PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC", "TEMP", "TMP", "TMPDIR",
            "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "VOLTA_HOME"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    env.update(NODE_ENV="test", NO_COLOR="1", TSX_DISABLE_CACHE="1", TZ="UTC")
    return env


def command(node: str, name: str) -> list[str]:
    if name not in OFFLINE:
        raise ValueError("Unreviewed or manual test")
    args = ["--unit"] if name in UNIT_ONLY else []
    return [node, "--import", "tsx", f"scripts/test-{name}.ts", *args]


# Scripts have several conventions, including assert-only checks with an OK line.
SUMMARY = re.compile(
    r"(?:\b\d+ pass(?:ed)?[ ,·]+\d+ fail(?:ed)?(?: ===)?|passed:\s*\d+, failed:\s*\d+|"
    r"^OK — \d+/\d+ passed|^OK(?: ·|:) .+|^=== OK ===|^Transfer draft: \d+ passed|checks passed)$",
    re.I,
)
FAILURE = re.compile(r"^(?:[✗✘]|FAIL(?:\s+|:\s*))\s*(.+)$")
REDACT = re.compile(r"secret|passw|token|api[_-]?key|bearer|credential|://|[A-Za-z0-9_-]{32}", re.I)


def classify(code: int, output: bytes) -> list[str]:
    """Keep labels in memory for diagnostics. Only their hashes can enter a snapshot."""
    lines = [s.strip() for s in output.decode("utf-8", "replace").splitlines() if s.strip()]
    last = lines[-1] if lines else ""
    labels = []
    for line in lines:
        match = FAILURE.match(line)
        if match and not line.startswith("FAIL — "):
            labels.append(match.group(1))
        elif code and not line.startswith("#") and re.search(
            r"\b(?:AssertionError|(?:Type|Range|Reference|Syntax)?Error:)", line
        ):
            labels.append(line)
    # Some scripts count failures without a standard label. A change must still be visible.
    red = re.search(r"\b[1-9]\d* FAIL(?:ED)?\b|\bfailed:\s*[1-9]\d*", last, re.I)
    if len(labels) > MAX_FAILURES:
        return ["failure count exceeded"]
    if labels:
        return labels
    if code or red:
        return [f"exit {code} " + hashlib.sha256(output).hexdigest()[:16]]
    if not SUMMARY.search(last) or re.search(r"\b0 pass(?:ed)?\b|\bpassed:\s*0\b", last, re.I):
        return ["incomplete output"]
    return []


def run(node: str, name: str) -> list[str]:
    with subprocess.Popen(command(node, name), cwd=ROOT, env=environment(),
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as child:
        expired = threading.Event()

        def stop():
            expired.set()
            child.kill()

        # Bound memory during collection, even if a broken test writes indefinitely.
        timer = threading.Timer(TIMEOUT, stop)
        timer.start()
        try:
            output = child.stdout.read(MAX_OUTPUT + 1)
            if len(output) > MAX_OUTPUT:
                child.kill()
                return ["output limit exceeded"]
            code = child.wait()
        finally:
            timer.cancel()
    return ["timeout"] if expired.is_set() else classify(code, output)


def failure_id(label: str) -> str:
    return hashlib.sha256(label.encode("utf-8")).hexdigest()[:24]


def snapshot(results: dict[str, list[str]]) -> dict:
    return {"version": 1, "selected": sorted(results),
            "failures": {name: [failure_id(s) for s in labels] for name, labels in results.items()}}


def read_base(text: str) -> dict[str, list[str]]:
    data = json.loads(text)
    if not isinstance(data, dict) or data.get("version") != 1:
        raise ValueError("Invalid baseline version")
    ids = data.get("failures")
    if not isinstance(ids, dict) or not ids or data.get("selected") != sorted(ids):
        raise ValueError("Incomplete baseline")
    if any(not re.fullmatch(r"[a-z0-9-]{1,72}", name) for name in ids):
        raise ValueError("Invalid baseline test name")
    removed = sorted(set(ids) - set(OFFLINE))
    if removed:
        raise ValueError(f"Baseline tests disappeared or are no longer offline: {removed[:10]}")
    for labels in ids.values():
        if not isinstance(labels, list) or len(labels) > MAX_FAILURES or not all(
            isinstance(s, str) and re.fullmatch("[0-9a-f]{24}", s) for s in labels
        ):
            raise ValueError("Invalid baseline failure IDs")
    return ids


def local_file(value: str) -> Path:
    directory = ROOT / ".local"
    path = ROOT / value
    if (path.parent != directory or not re.fullmatch(r"[\w.-]+\.json", path.name) or path.is_symlink()
            or directory.resolve() != directory or path.resolve().parent != directory):
        raise ValueError("Keep test reports directly under .local/ as JSON files")
    return path


def report(results: dict[str, list[str]], base: dict[str, list[str]]) -> int:
    new = 0
    for name, labels in results.items():
        previous = Counter(base.get(name, []))
        for label in labels:
            key = failure_id(label)
            if previous[key]:
                previous[key] -= 1
                continue
            new += 1
            if new <= MAX_SHOWN:
                detail = "[detail omitted]" if REDACT.search(label) else label[:160]
                print(f"{'NEW ' if base else ''}FAIL {name} [{key[:10]}] {detail}")
    if new > MAX_SHOWN:
        print(f"{new - MAX_SHOWN} additional failures omitted")
    red = sum(bool(labels) for labels in results.values())
    print(f"Offline scripts: {len(results) - red}/{len(results)} passed, {red} failed, "
          f"{new} {'new ' if base else ''}failure(s)")
    return int(red > 0)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("tests", nargs="*", metavar="test-name")
    parser.add_argument("--jobs", type=int, choices=range(1, 9), default=4)
    parser.add_argument("--save")
    parser.add_argument("--base")
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args(argv)
    try:
        names = select(args.tests)
        if args.list:
            if args.save or args.base:
                raise ValueError("--list does not run or compare tests")
            print(*names, sep="\n")
            return 0
        source = local_file(args.base) if args.base else None
        dest = local_file(args.save) if args.save else None
        if source and source == dest:
            raise ValueError("Use a separate output file to preserve the baseline")
        if source and source.stat().st_size > 1024 * 1024:
            raise ValueError("Baseline exceeds 1 MiB")
        base = read_base(source.read_text(encoding="utf-8")) if source else {}
        node = shutil.which("node")
        if not node or not (ROOT / "node_modules/tsx/package.json").is_file():
            raise ValueError("Node and local tsx are required. Check the pnpm install.")
        started = time.monotonic()
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            results = dict(zip(names, pool.map(lambda n: run(node, n), names)))
        if not names or set(results) != set(names):
            raise ValueError("Incomplete run")
        if dest:
            dest.parent.mkdir(exist_ok=True)
            dest.write_text(json.dumps(snapshot(results), indent=2) + "\n", encoding="utf-8")
        code = report(results, base)
        print(f"Elapsed: {time.monotonic() - started:.1f}s")
        return code
    except (OSError, ValueError) as exc:
        print(f"Runner error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
