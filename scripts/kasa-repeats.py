#!/usr/bin/env python3
"""Count repeated user messages per ISO week.

Read-only. Prints normalized keys (max 40 chars), never full message text.
Input: <root>/_vault/sessions/*/e-*.md, line 1 only: <!-- kasa {JSON} -->.

--intents is opt-in. It suggests skill candidates and does not write skills.
"""
import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

NUDGE = re.compile(r"napiyorduk|devam|go on|continue|say ok|soo", re.IGNORECASE)
PREFIX = "<!-- kasa "
MIN_COUNT = 3
TOP = 15
KEY_LEN = 40
REF_CAP = 8
INTENT_MAX = 240
INJECTED_SPAN = re.compile(
    r"<(attachment|system-reminder|project-context)(?:\s[^>]*)?>.*?(?:</\1\s*>|$)",
    re.DOTALL,
)
INJECTED_MARKERS = (
    "Kasa reference data", "Kasa episodic reference",
    "RFC 2119 keywords", "Retrieved automatically for this request",
)
INTENT_SPAN = re.compile(
    r"<(attachment|system-reminder|system-notice|system-interrupt|glyph-tokens|project-context)"
    r"(?:\s[^>]*)?>.*?</\1\s*>",
    re.DOTALL | re.IGNORECASE,
)
INTENT_TAG = re.compile(
    r"</?(?:attachment|system-reminder|system-notice|system-interrupt|glyph-tokens|project-context)\b[^>]*>",
    re.IGNORECASE,
)
SKILL_LINE = re.compile(
    r"Read skill://|\[Skill file:|GÖREV:|Read\s+\S*SKILL\.md",
    re.IGNORECASE,
)
HARNESS_LINES = (
    "[System Instructions]",
    "You are omp's trusted coding assistant.",
    "RFC 2119 keywords",
    "Kasa reference data",
    "Kasa episodic reference",
    "Retrieved automatically for this request",
    "PRIORITY:",
)
WORKER_KIND = {"sub", "task", "worker", "agent"}
NUDGE_ONLY = re.compile(
    r"(?i)^[\s\"']*(?:say\s*ok|ok|hi|devam|go on|continue|napiyorduk|soo+)[\s\"'.!]*$"
)
OPERATIONS = (
    {
        "id": "fix",
        "pattern": re.compile(r"(?i)(?:\bfix\b|\bdüzelt\b)"),
        "suggestion": "review existing diagnosing-bugs skill for reuse; do not create a duplicate",
    },
    {
        "id": "explain",
        "pattern": re.compile(r"(?i)(?:\bexplain\b|\baçıkl(?:a|ama)\b)"),
        "suggestion": "review existing clarity skill for reuse; do not create a duplicate",
    },
    {
        "id": "orchestrate",
        "pattern": re.compile(r"(?i)(?:\borchestrate\b|\bworkflowz\b|\borkestre\b)"),
        "suggestion": "review existing orchestrate skill for reuse; do not create a duplicate",
    },
)
LIMITATIONS = (
    "Same first 40 characters are not treated as the same intent.",
    "Only explicit Turkish and English operation patterns are grouped. This is not semantic accuracy.",
    "Operation families are not proof that the same task or need recurred.",
    "Delegated or assistant messages are excluded only when a provenance header says so.",
    "A message matching more than one operation is left ungrouped.",
    "No skill file is written and no shared policy is promoted.",
)


def request_text(text: str) -> str:
    """Follow hazirlik-ara.py's span/record rules before counting requests."""
    text = INJECTED_SPAN.sub("", text)
    return "" if any(marker in text for marker in INJECTED_MARKERS) else text


def normalize(text: str) -> str:
    """Lowercase, drop non-letters/digits, keep Turkish letters, first 40."""
    return "".join(ch for ch in text.lower() if ch.isalnum())[:KEY_LEN]


def cut_system_instructions(text: str) -> str:
    """Drop a [System Instructions] block. Keep text before it and after its close."""
    marker = "[System Instructions]"
    start = text.find(marker)
    if start < 0:
        return text
    close = "</system-reminder>"
    end = text.rfind(close)
    if end > start:
        return text[:start] + "\n" + text[end + len(close):]
    kept = [line for line in text.splitlines() if marker not in line]
    return "\n".join(kept)


def cut_skill_lines(text: str) -> str:
    """Drop skill-preamble lines. Keep the user lines around them."""
    return "\n".join(line for line in text.splitlines() if not SKILL_LINE.search(line))


def cut_harness_lines(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines()
        if not any(marker in line for marker in HARNESS_LINES)
    )


def intent_text(text: str) -> str:
    """Remove known wrappers. Do not drop the user request that follows them."""
    text = cut_system_instructions(text)
    text = INTENT_SPAN.sub("\n", text)
    text = INTENT_TAG.sub("", text)
    text = cut_skill_lines(text)
    text = cut_harness_lines(text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def provenance_delegated(record: dict) -> bool:
    """True only when a header field says this turn is not the user's."""
    attribution = record.get("attribution")
    if isinstance(attribution, str) and attribution not in ("", "user"):
        return True
    delegated = record.get("delegated")
    if delegated is True or delegated in ("true", "yes", "1", 1):
        return True
    for key in ("kind", "agent"):
        value = record.get(key)
        if isinstance(value, str) and value.lower() in WORKER_KIND:
            return True
    return False



def operation_of(text: str):
    """Return one operation id, or None when the match is absent or ambiguous."""
    line = next((item.strip() for item in text.splitlines() if item.strip()), "")
    target = text if len(text) <= INTENT_MAX else line
    if not target or len(target) > INTENT_MAX:
        return None
    hits = [op for op in OPERATIONS if op["pattern"].search(target)]
    if len(hits) != 1:
        return None
    return hits[0]


def nudge_only(text: str) -> bool:
    return bool(NUDGE_ONLY.match(text.strip()))


def parse_header(line: str):
    line = line.strip()
    if not line.startswith(PREFIX) or not line.endswith("-->"):
        return None
    raw = line[len(PREFIX):]
    raw = raw[:-4] if raw.endswith(" -->") else raw[:-3].rstrip()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    return payload


def parse_timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        ts = datetime.fromisoformat(text)
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts.astimezone()


def week_of(ts: datetime) -> str:
    iso = ts.isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


def read_user(path: Path):
    """Line 1 only. None unless role is exactly user and the header parses."""
    try:
        with path.open(encoding="utf-8", errors="replace") as handle:
            line = handle.readline()
    except OSError:
        return None
    payload = parse_header(line)
    if not payload or payload.get("role") != "user":
        return None
    text = payload.get("text")
    ts = parse_timestamp(payload.get("timestamp"))
    if not isinstance(text, str) or ts is None:
        return None
    record = {"text": text, "timestamp": ts, "path": path}
    for key in ("attribution", "delegated", "kind", "agent", "source", "harness", "messageIndex", "sessionId"):
        if key in payload:
            record[key] = payload[key]
    return record


def select_rows(counts: Counter) -> list:
    rows = [
        {"week": week, "key": key, "count": count}
        for (week, key), count in counts.items()
        if count >= MIN_COUNT
    ]
    rows.sort(key=lambda row: (-row["count"], row["week"], row["key"]))
    return rows[:TOP]


def collect(root: Path, since: date) -> dict:
    counts: Counter = Counter()
    nudge_total = 0
    sessions = Path(root) / "_vault" / "sessions"
    paths = sessions.glob("*/e-*.md") if sessions.is_dir() else ()
    for path in paths:
        item = read_user(path)
        if item is None or item["timestamp"].date() < since:
            continue
        text = request_text(item["text"])
        if NUDGE.search(text):
            nudge_total += 1
        key = normalize(text)
        if not key:
            continue
        counts[(week_of(item["timestamp"]), key)] += 1
    return {
        "since": since.isoformat(),
        "nudge_total": nudge_total,
        "rows": select_rows(counts),
    }


def iter_user(root: Path, since: date):
    sessions = Path(root) / "_vault" / "sessions"
    if not sessions.is_dir():
        return
    for path in sessions.glob("*/e-*.md"):
        item = read_user(path)
        if item is None or item["timestamp"].date() < since:
            continue
        yield item


def collect_intents(root: Path, since: date) -> dict:
    """Group explicit operations. Do not write skills or emit message text."""
    grouped = defaultdict(list)
    excluded = Counter()
    for item in iter_user(root, since):
        if provenance_delegated(item):
            excluded["delegated"] += 1
            continue
        cleaned = intent_text(item["text"])
        if not cleaned:
            excluded["harness_only"] += 1
            continue
        if nudge_only(cleaned):
            excluded["nudge"] += 1
            continue
        op = operation_of(cleaned)
        if op is None:
            excluded["ungrouped"] += 1
            continue
        path = item["path"]
        grouped[op["id"]].append(f"{path.parent.name}/{path.name}")
    candidates = []
    for op in OPERATIONS:
        refs = sorted(grouped.get(op["id"], []))
        if len(refs) < MIN_COUNT:
            continue
        candidates.append({
            "operation": op["id"],
            "count": len(refs),
            "suggestion": op["suggestion"],
            "ref_count": len(refs),
            "refs": refs[:REF_CAP],
        })
    candidates.sort(key=lambda row: (-row["count"], row["operation"]))
    return {
        "since": since.isoformat(),
        "mode": "intents",
        "writes_skills": False,
        "excluded": dict(excluded),
        "candidates": candidates,
        "limitations": list(LIMITATIONS),
    }


def render_markdown(report: dict) -> str:
    lines = ["| week | key | count |", "|---|---|---|"]
    for row in report["rows"]:
        lines.append(f"| {row['week']} | {row['key']} | {row['count']} |")
    lines.append("")
    lines.append(f"nudge_total: {report['nudge_total']}")
    return "\n".join(lines) + "\n"


def render_json(report: dict) -> str:
    return json.dumps(report, ensure_ascii=False, indent=2) + "\n"


def render_intents_markdown(report: dict) -> str:
    lines = [
        "| operation | count | suggestion | refs |",
        "|---|---|---|---|",
    ]
    for row in report["candidates"]:
        shown = ", ".join(row["refs"])
        if row["ref_count"] > len(row["refs"]):
            shown = f"{shown} (+{row['ref_count'] - len(row['refs'])})"
        lines.append(
            f"| {row['operation']} | {row['count']} | {row['suggestion']} | {shown} |"
        )
    lines.append("")
    lines.append("writes_skills: false")
    excluded = report["excluded"]
    lines.append(
        "excluded: "
        + ", ".join(f"{key}={excluded[key]}" for key in sorted(excluded))
    )
    lines.append("limitations:")
    for item in report["limitations"]:
        lines.append(f"- {item}")
    return "\n".join(lines) + "\n"


def render_intents_json(report: dict) -> str:
    return json.dumps(report, ensure_ascii=False, indent=2) + "\n"


def default_since(today: date | None = None) -> date:
    return (today or date.today()) - timedelta(days=7)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path.home() / "Kasa"))
    parser.add_argument("--since", default=None, help="YYYY-MM-DD (default: 7 days ago)")
    parser.add_argument("--json", action="store_true", dest="as_json")
    parser.add_argument(
        "--intents",
        action="store_true",
        help="opt-in operation candidates; does not write skills",
    )
    args = parser.parse_args(argv)
    since = date.fromisoformat(args.since) if args.since else default_since()
    root = Path(args.root).expanduser()
    if args.intents:
        report = collect_intents(root, since)
        rendered = render_intents_json(report) if args.as_json else render_intents_markdown(report)
    else:
        report = collect(root, since)
        rendered = render_json(report) if args.as_json else render_markdown(report)
    sys.stdout.write(rendered)
    return 0


if __name__ == "__main__":
    sys.exit(main())