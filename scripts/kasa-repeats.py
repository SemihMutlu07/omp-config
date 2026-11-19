#!/usr/bin/env python3
"""Count repeated user messages per ISO week.

Read-only. Prints normalized keys (max 40 chars), never full message text.
Input: <root>/_vault/sessions/*/e-*.md, line 1 only: <!-- kasa {JSON} -->.

--intents is opt-in. It lists only the open operation families
(fix, explain, orchestrate), suggests an existing skill, and does not write one.
Every emitted item has a provenance line: source path and date.
Decision rank drops a superseded note instead of placing it next to the current one.
"""
import argparse
import json
import os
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
DECISION_CAP = 8
NOTE_HEAD = 32_768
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
NOTE_ROOTS = ("domains", "projects", "thoughts", "_vault", "handoff", "bookmarks")
DENIED_PARTS = {
    "private", "journal", "people", "secrets", "credentials",
    "sessions", "archive", "auto", "inbox", "context-packs",
}
SKILL_ROOTS = (
    Path.home() / ".agents" / "skills",
    Path(__file__).resolve().parents[1] / "skills",
)
SUPERSEDES_LINE = re.compile(r"(?im)^supersedes:\s*(\S+)")
STATUS_LINE = re.compile(r"(?m)^status:\s*[\"']?([a-z]+)[\"']?\b")
OPERATIONS = (
    {
        "id": "fix",
        "pattern": re.compile(r"(?i)(?:\bfix\b|\bdüzelt\b)"),
        "skill": "diagnosing-bugs",
    },
    {
        "id": "explain",
        "pattern": re.compile(r"(?i)(?:\bexplain\b|\baçıkl(?:a|ama)\b)"),
        "skill": "clarity",
    },
    {
        "id": "orchestrate",
        "pattern": re.compile(r"(?i)(?:\borchestrate\b|\bworkflowz\b|\borkestre\b)"),
        "skill": "orchestrate",
    },
)
LIMITATIONS = (
    "Same first 40 characters are not treated as the same intent.",
    "Only explicit Turkish and English operation patterns are grouped. This is not semantic accuracy.",
    "Operation families are not proof that the same task or need recurred.",
    "Delegated or assistant messages are excluded only when a provenance header says so.",
    "A message matching more than one operation is left ungrouped.",
    "No skill file is written and no shared policy is promoted.",
    "A superseded decision is omitted from the rank by marker or supersedes link. This is not semantic dedup.",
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


def existing_skill(name: str):
    """Return the skill name only when a SKILL.md is already on disk."""
    for root in SKILL_ROOTS:
        if (root / name / "SKILL.md").is_file():
            return name
    return None


def suggestion_for(op: dict) -> str:
    """Name an existing skill to reuse. Never propose a new skill."""
    found = existing_skill(op["skill"])
    if found:
        return f"reuse existing {found} skill; do not create a new skill"
    return "do not create a new skill; no existing skill directory was found"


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


def provenance_item(path: Path, root: Path, ts: datetime) -> dict:
    return {"path": path.relative_to(root).as_posix(), "date": ts.date().isoformat()}


def provenance_line(item: dict) -> str:
    return f"{item['path']} {item['date']}"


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


def attach_provenance(rows: list, sources: dict) -> list:
    for row in rows:
        refs = sorted(
            sources.get((row["week"], row["key"]), []),
            key=lambda item: item["path"],
        )
        row["provenance"] = refs[:REF_CAP]
    return rows


def collect(root: Path, since: date) -> dict:
    counts: Counter = Counter()
    sources = defaultdict(list)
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
        week = week_of(item["timestamp"])
        counts[(week, key)] += 1
        sources[(week, key)].append(provenance_item(path, root, item["timestamp"]))
    return {
        "since": since.isoformat(),
        "nudge_total": nudge_total,
        "rows": attach_provenance(select_rows(counts), sources),
        "decisions": collect_decisions(root),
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
        grouped[op["id"]].append({
            "ref": f"{path.parent.name}/{path.name}",
            "path": path.relative_to(root).as_posix(),
            "date": item["timestamp"].date().isoformat(),
        })
    candidates = []
    for op in OPERATIONS:
        refs = sorted(grouped.get(op["id"], []), key=lambda item: item["path"])
        if len(refs) < MIN_COUNT:
            continue
        shown = refs[:REF_CAP]
        candidates.append({
            "operation": op["id"],
            "count": len(refs),
            "skill": existing_skill(op["skill"]),
            "suggestion": suggestion_for(op),
            "ref_count": len(refs),
            "refs": [item["ref"] for item in shown],
            "provenance": [{"path": item["path"], "date": item["date"]} for item in shown],
        })
    candidates.sort(key=lambda row: (-row["count"], row["operation"]))
    return {
        "since": since.isoformat(),
        "mode": "intents",
        "writes_skills": False,
        "operation_families": [op["id"] for op in OPERATIONS],
        "excluded": dict(excluded),
        "candidates": candidates,
        "limitations": list(LIMITATIONS),
        "decisions": collect_decisions(root),
    }


def fold_marker(text: str) -> str:
    return text.replace("İ", "i").replace("I", "ı").replace("ı", "i").casefold()


def status_name(text: str) -> str:
    match = STATUS_LINE.search(fold_marker(text))
    return match.group(1) if match else ""


def is_superseded(text: str) -> bool:
    """Marker check only. Same strings the injector penalizes, plus an explicit link."""
    folded = fold_marker(text)
    if "[iptal]" in folded:
        return True
    if status_name(text) in ("superseded", "canceled", "cancelled"):
        return True
    if re.search(r"(?m)^superseded-by:\s*\S", folded):
        return True
    if re.search(r"(?m)^>\s*\*\*superseded\b", folded):
        return True
    return False


def is_decision(text: str) -> bool:
    folded = fold_marker(text)
    if is_superseded(text):
        return True
    if "**karar:**" in folded or re.search(r"(?m)^##\s+karar\b", folded):
        return True
    if re.search(r"type:\s*[\"']?(?:architecture-decision|decision-record)\b", folded):
        return True
    if status_name(text) in ("active", "decided"):
        return True
    if "[aktif]" in folded:
        return True
    return False


def supersedes_targets(text: str) -> list:
    return [match.group(1).strip("\"'") for match in SUPERSEDES_LINE.finditer(text)]

def note_date(path: Path, rel: str, text: str) -> str:
    match = re.search(r"(\d{4}-\d{2}-\d{2})", rel)
    if match:
        try:
            return datetime.strptime(match.group(1), "%Y-%m-%d").date().isoformat()
        except ValueError:
            pass
    match = re.search(r"(?m)^date:\s*(\d{4}-\d{2}-\d{2})", text)
    if match:
        try:
            return datetime.strptime(match.group(1), "%Y-%m-%d").date().isoformat()
        except ValueError:
            pass
    return datetime.fromtimestamp(path.stat().st_mtime).date().isoformat()


def denied_note(rel: str) -> bool:
    parts = Path(rel).parts
    if any(part.startswith(".") or part.casefold() in DENIED_PARTS for part in parts):
        return True
    return rel == "_vault/tasks" or rel.startswith("_vault/tasks/")


def iter_notes(root: Path):
    root = root.resolve()
    for name in NOTE_ROOTS:
        base = root / name
        if not base.is_dir() or base.is_symlink():
            continue
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            rel_dir = Path(dirpath).resolve().relative_to(root).as_posix()
            if denied_note(rel_dir):
                dirnames[:] = []
                continue
            dirnames[:] = [
                item for item in dirnames
                if not item.startswith(".")
                and item.casefold() not in DENIED_PARTS
                and not (Path(dirpath) / item).is_symlink()
                and not denied_note(f"{rel_dir}/{item}" if rel_dir != "." else item)
            ]
            for filename in filenames:
                if not filename.endswith(".md"):
                    continue
                path = Path(dirpath) / filename
                if path.is_symlink():
                    continue
                yield path


def resolve_target(target: str, by_path: dict):
    cleaned = target.replace("\\", "/").lstrip("./")
    if cleaned in by_path:
        return by_path[cleaned]
    matches = [item for rel, item in by_path.items() if rel.endswith("/" + cleaned)]
    if len(matches) == 1:
        return matches[0]
    return None


def collect_decisions(root: Path) -> dict:
    """Rank current decisions. A superseded note is not placed beside one."""
    root = Path(root).resolve()
    notes = []
    by_path = {}
    for path in iter_notes(root):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")[:NOTE_HEAD]
        except OSError:
            continue
        if not is_decision(text):
            continue
        rel = path.relative_to(root.resolve()).as_posix()
        item = {
            "path": rel,
            "date": note_date(path, rel, text),
            "superseded": is_superseded(text),
            "targets": supersedes_targets(text),
        }
        notes.append(item)
        by_path[rel] = item
    for item in notes:
        if item["superseded"]:
            continue
        for target in item["targets"]:
            match = resolve_target(target, by_path)
            if match is not None and match is not item:
                match["superseded"] = True
    ranked = []
    excluded = []
    for item in notes:
        row = {
            "path": item["path"],
            "date": item["date"],
            "provenance": f"{item['path']} {item['date']}",
        }
        if item["superseded"]:
            row["marker"] = "superseded"
            excluded.append(row)
        else:
            ranked.append(row)
    ranked.sort(key=lambda row: row["path"])
    ranked.sort(key=lambda row: row["date"], reverse=True)
    excluded.sort(key=lambda row: (row["date"], row["path"]))
    return {
        "ranked": ranked[:DECISION_CAP],
        "excluded": excluded[:TOP],
        "superseded_not_ranked": len(excluded),
    }


def render_provenance(lines: list, items: list) -> None:
    for item in items:
        lines.append(f"provenance: {provenance_line(item)}")


def render_markdown(report: dict) -> str:
    lines = ["| week | key | count |", "|---|---|---|"]
    for row in report["rows"]:
        lines.append(f"| {row['week']} | {row['key']} | {row['count']} |")
        render_provenance(lines, row["provenance"])
    lines.append("")
    lines.append(f"nudge_total: {report['nudge_total']}")
    lines.extend(render_decisions(report["decisions"]))
    return "\n".join(lines) + "\n"


def render_json(report: dict) -> str:
    return json.dumps(report, ensure_ascii=False, indent=2) + "\n"


def render_decisions(decisions: dict) -> list:
    lines = ["", "decisions:"]
    if not decisions["ranked"]:
        lines.append("(none)")
    for item in decisions["ranked"]:
        lines.append(f"provenance: {item['provenance']}")
    lines.append(f"superseded_not_ranked: {decisions['superseded_not_ranked']}")
    return lines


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
        render_provenance(lines, row["provenance"])
    lines.append("")
    lines.append("writes_skills: false")
    lines.append("operation_families: " + ", ".join(report["operation_families"]))
    excluded = report["excluded"]
    lines.append(
        "excluded: "
        + ", ".join(f"{key}={excluded[key]}" for key in sorted(excluded))
    )
    lines.append("limitations:")
    for item in report["limitations"]:
        lines.append(f"- {item}")
    lines.extend(render_decisions(report["decisions"]))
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
