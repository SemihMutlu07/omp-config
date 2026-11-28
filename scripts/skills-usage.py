#!/usr/bin/env python3
"""Audit installed skills. Prints a usage table and reversible mv commands.

Dry-run only: this script never moves, deletes, or edits a skill.

Live counts need an events JSON exported from archive (eval), because archive
is not a CLI. Expected shape::

    {
      "reads": [{"at": "...", "args": "..."}],
      "assistant": [{"at": "...", "text": "...", "match": "..."}],
      "prompts": [{"at": "...", "text": "...", "uses": 1}]
    }

Counts, per skill name, over the records you pass:

- read args matching ``skill://<name>`` or ``skills/<name>/SKILL``
- prompt text containing ``/skill:<name>`` (each row counts its ``uses``, else 1)
- assistant text or match containing ``skill://<name>``

``uses_60d`` is the sum of those three channels. A name boundary stops
``grill`` from matching ``grill-me``.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

KEEP_MIN = 3
ARCHIVE_DAY = "2026-11-29"
READ_NAME = r"[A-Za-z0-9][A-Za-z0-9._-]*"
BLOCK_MARK = {">", ">-", ">+", "|", "|-", "|+"}

OVERLAP_FAMILIES = (
    {
        "id": "grill",
        "members": (
            "grill",
            "ask-pocock",
            "research-before-build",
            "goal",
            "upskill",
            "onboard",
        ),
        "why": (
            "Hepsi işe başlamadan önce soru veya akış seçtirir. "
            "grill planı veya fikri formla sıkıştırıp karar verir. "
            "ask-pocock yüklü listeden akış seçer; ilk rota grill. "
            "research-before-build yeni fikirde örnek arar; grill'in fikir moduyla aynı kapı. "
            "goal bitene kadar bir hedef kovalatır; onboard ilk hedefi röportajla seçer. "
            "upskill geçmiş oturumdan skill önerir: akış seçiminin meta hali."
        ),
    },
    {
        "id": "close-loop",
        "members": (
            "loop-closer",
            "proof-before-done",
            "no-reask",
            "kasa-first",
            "napiyorduk",
        ),
        "why": (
            "loop-closer oturum başında durumu toplar, napiyorduk/devam tekrarını yasaklar, "
            "bitişi kanıtla kapatır. proof-before-done aynı kanıt kuralı. "
            "no-reask cevaplanmış soruyu ve 'nerede kaldık' taramasını tekrarlar. "
            "kasa-first yazma hedefini Kasa yapar; loop-closer bunu varsayar. "
            "napiyorduk devam noktasını geri yükler; diğer üçü aynı işi tarif eder."
        ),
    },
)

VERDICT_ORDER = {"ARCHIVE-CANDIDATE": 0, "MERGE": 1, "LOW": 2, "KEEP": 3}


def split_frontmatter(text: str) -> str:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return ""
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            return "\n".join(lines[1:index])
    return ""


def unquote(raw: str) -> str:
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in {"'", '"'}:
        body = raw[1:-1]
        if raw[0] == "'":
            return body.replace("''", "'")
        return bytes(body, "utf-8").decode("unicode_escape") if "\\" in body else body
    return raw


def unfold(style: str, body: list[str]) -> str:
    indents = [len(line) - len(line.lstrip(" ")) for line in body if line.strip()]
    indent = min(indents) if indents else 0
    stripped = [line[indent:] if line.startswith(" " * indent) else line.lstrip(" ") for line in body]
    if style.startswith("|"):
        text = "\n".join(stripped)
        return text[:-1] if style == "|-" and text.endswith("\n") else text.rstrip("\n")
    parts: list[str] = []
    for line in stripped:
        if line.strip() == "":
            if parts and parts[-1] != "\n":
                parts.append("\n")
            continue
        if parts and parts[-1] != "\n":
            parts.append(" ")
        parts.append(line.strip())
    return "".join(parts).strip()


def parse_frontmatter(text: str) -> dict[str, str]:
    """Top-level frontmatter keys only. Enough for description and the disable flag."""
    fields: dict[str, str] = {}
    lines = split_frontmatter(text).splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        if not line.strip() or line[0] in " \t#":
            index += 1
            continue
        if ":" not in line:
            index += 1
            continue
        key, _, raw = line.partition(":")
        key = key.strip()
        raw = raw.strip()
        index += 1
        if raw in BLOCK_MARK:
            body: list[str] = []
            while index < len(lines):
                nxt = lines[index]
                if nxt.strip() == "":
                    body.append("")
                    index += 1
                    continue
                if nxt[0] not in " \t":
                    break
                body.append(nxt)
                index += 1
            fields[key] = unfold(raw, body)
            continue
        fields[key] = unquote(raw)
    return fields


def is_true(value: str | None) -> bool:
    return (value or "").strip().lower() in {"true", "yes", "on"}


def description_of(text: str) -> tuple[str, bool]:
    fields = parse_frontmatter(text)
    return fields.get("description", ""), is_true(fields.get("disable-model-invocation"))


def curated_names(text: str) -> set[str]:
    match = re.search(r"export const CURATED_SKILLS\b.*?=\s*\[(.*?)\];", text, re.S)
    if not match:
        return set()
    block = match.group(1)
    names = set(re.findall(r"\bname:\s*[\"']([^\"']+)[\"']", block))
    for also in re.findall(r"\balso:\s*\[([^\]]*)\]", block):
        names.update(re.findall(r"[\"']([^\"']+)[\"']", also))
    return names


def overlap_names() -> dict[str, str]:
    found: dict[str, str] = {}
    for family in OVERLAP_FAMILIES:
        for name in family["members"]:
            found[name] = family["id"]
    return found


def name_pattern(name: str) -> re.Pattern[str]:
    token = re.escape(name)
    return re.compile(
        rf"skill://{token}(?![A-Za-z0-9._-])"
        rf"|skills/{token}/SKILL(?:\.md)?(?![A-Za-z0-9_-])"
        rf"|/skill:{token}(?![A-Za-z0-9._-])"
    )


def iter_strings(value: object):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from iter_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from iter_strings(item)


def parse_at(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def later(current: datetime | None, candidate: datetime | None) -> datetime | None:
    if candidate is None:
        return current
    if current is None or candidate > current:
        return candidate
    return current


def prompt_weight(record: dict) -> int:
    uses = record.get("uses")
    if isinstance(uses, bool) or not isinstance(uses, int) or uses < 1:
        return 1
    return uses


def count_usage(names: list[str], events: dict) -> dict[str, dict]:
    """Sum the three archive channels. One record counts a skill at most once per channel hit."""
    patterns = {name: name_pattern(name) for name in names}
    rows = {
        name: {"reads": 0, "prompts": 0, "assistant": 0, "uses": 0, "last": None}
        for name in names
    }
    reads = events.get("reads") or []
    assistant = events.get("assistant") or []
    prompts = events.get("prompts") or []

    for record in reads:
        if not isinstance(record, dict):
            continue
        blob = "\n".join(iter_strings(record.get("args", record.get("text", ""))))
        at = parse_at(record.get("at"))
        for name, pattern in patterns.items():
            if pattern.search(blob):
                row = rows[name]
                row["reads"] += 1
                row["uses"] += 1
                row["last"] = later(row["last"], at)

    for record in assistant:
        if not isinstance(record, dict):
            continue
        blob = "\n".join(
            part for part in (record.get("text"), record.get("match")) if isinstance(part, str)
        )
        at = parse_at(record.get("at"))
        for name, pattern in patterns.items():
            if f"skill://{name}" in blob and pattern.search(blob):
                row = rows[name]
                row["assistant"] += 1
                row["uses"] += 1
                row["last"] = later(row["last"], at)

    for record in prompts:
        if not isinstance(record, dict):
            continue
        text = record.get("text") if isinstance(record.get("text"), str) else ""
        weight = prompt_weight(record)
        at = parse_at(record.get("at"))
        for name, pattern in patterns.items():
            if f"/skill:{name}" in text and pattern.search(text):
                row = rows[name]
                row["prompts"] += weight
                row["uses"] += weight
                row["last"] = later(row["last"], at)
    return rows


def verdict_for(uses: int, curated: bool, overlap: bool) -> str:
    if uses >= KEEP_MIN or curated:
        return "KEEP"
    if overlap:
        return "MERGE"
    if uses == 0:
        return "ARCHIVE-CANDIDATE"
    return "LOW"


def load_skill(path: Path, location: str) -> dict:
    text = (path / "SKILL.md").read_text(encoding="utf-8", errors="replace")
    description, disabled = description_of(text)
    return {
        "name": path.name,
        "location": location,
        "description": description,
        "description_chars": len(description),
        "disabled": disabled,
        "injected": location == "agents" and not disabled,
    }


def load_skills(root: Path, location: str, skip: set[str] | None = None) -> list[dict]:
    skip = skip or set()
    rows = []
    if not root.is_dir():
        return rows
    for entry in sorted(root.iterdir(), key=lambda item: item.name):
        if entry.name.startswith(".") or entry.name.startswith("_"):
            continue
        if entry.name in skip or not (entry / "SKILL.md").is_file():
            continue
        rows.append(load_skill(entry, location))
    return rows


def build_rows(skills: list[dict], usage: dict[str, dict], curated: set[str], overlap: dict[str, str]) -> list[dict]:
    rows = []
    for skill in skills:
        counted = usage.get(skill["name"]) or {"reads": 0, "prompts": 0, "assistant": 0, "uses": 0, "last": None}
        family = overlap.get(skill["name"], "")
        uses = counted["uses"]
        last = counted["last"]
        row = {
            **skill,
            "reads": counted["reads"],
            "prompts": counted["prompts"],
            "assistant": counted["assistant"],
            "uses_60d": uses,
            "last_used": last.astimezone().date().isoformat() if last else "",
            "curated": skill["name"] in curated,
            "overlap": family,
            "verdict": verdict_for(uses, skill["name"] in curated, bool(family)),
        }
        rows.append(row)
    rows.sort(key=lambda item: (VERDICT_ORDER[item["verdict"]], item["uses_60d"], item["name"]))
    return rows


def clutter(rows: list[dict]) -> dict[str, int]:
    injected = [row for row in rows if row["injected"]]
    archive = [row for row in injected if row["verdict"] == "ARCHIVE-CANDIDATE"]
    return {
        "injected_skills": len(injected),
        "injected_chars": sum(row["description_chars"] for row in injected),
        "archive_skills": len(archive),
        "archive_chars": sum(row["description_chars"] for row in archive),
    }


def display_path(path: Path) -> str:
    try:
        return "~/" + path.resolve().relative_to(Path.home()).as_posix()
    except ValueError:
        return str(path)


def dry_run_commands(rows: list[dict], root: Path, day: str = ARCHIVE_DAY) -> list[str]:
    """Exact mv lines a human could run. Nothing here executes them."""
    commands = []
    for row in rows:
        if row["verdict"] != "ARCHIVE-CANDIDATE" or row["location"] != "agents":
            continue
        src = display_path(root / row["name"])
        dest = display_path(root / "_archive" / day / row["name"])
        commands.append(f"mv {src} {dest}")
    return commands


def render_table(rows: list[dict]) -> list[str]:
    header = (
        "| skill | uses_60d | reads | prompts | assistant | last_used | description_chars | "
        "disabled | injected | verdict | overlap |"
    )
    lines = [header, "|---|---:|---:|---:|---:|---|---:|---|---|---|---|"]
    for row in rows:
        lines.append(
            "| {name} | {uses_60d} | {reads} | {prompts} | {assistant} | {last} | {chars} | "
            "{disabled} | {injected} | {verdict} | {overlap} |".format(
                name=row["name"],
                uses_60d=row["uses_60d"],
                reads=row["reads"],
                prompts=row["prompts"],
                assistant=row["assistant"],
                last=row["last_used"] or "-",
                chars=row["description_chars"],
                disabled="yes" if row["disabled"] else "no",
                injected="yes" if row["injected"] else "no",
                verdict=row["verdict"],
                overlap=row["overlap"] or "-",
            )
        )
    return lines


def render_report(rows: list[dict], commands: list[str], events_note: str, day: str) -> str:
    totals = clutter(rows)
    counts: dict[str, int] = {}
    for row in rows:
        counts[row["verdict"]] = counts.get(row["verdict"], 0) + 1
    lines = [
        "# Skill kullanım denetimi",
        "",
        events_note,
        "",
        (
            f"Karar: KEEP = {KEEP_MIN}+ kullanım veya CURATED_SKILLS "
            "(name ve also). MERGE = çakışan aile, KEEP eşiğinin altında. "
            "ARCHIVE-CANDIDATE = 0 kullanım, küratör değil, çakışan aile değil. "
            "LOW = 1–2 kullanım; arşiv listesine girmez."
        ),
        "",
        (
            f"Özet: {len(rows)} skill, "
            f"KEEP {counts.get('KEEP', 0)}, MERGE {counts.get('MERGE', 0)}, "
            f"LOW {counts.get('LOW', 0)}, ARCHIVE-CANDIDATE {counts.get('ARCHIVE-CANDIDATE', 0)}."
        ),
        "",
        "## Tablo",
        "",
        *render_table(rows),
        "",
        "## Çakışma",
        "",
    ]
    by_name = {row["name"]: row for row in rows}
    for family in OVERLAP_FAMILIES:
        lines.append(f"### {family['id']}")
        lines.append("")
        lines.append(family["why"])
        lines.append("")
        for name in family["members"]:
            row = by_name.get(name)
            if row is None:
                lines.append(f"- `{name}`: bu taramada yok.")
                continue
            lines.append(
                f"- `{name}` ({row['verdict']}, {row['uses_60d']} kullanım, "
                f"{row['description_chars']} kar): {row['description']}"
            )
        lines.append("")
    lines.extend(
        [
            "## Kalabalık maliyeti",
            "",
            (
                "Her oturuma enjekte edilen metin, `~/.agents/skills` içinde "
                "`disable-model-invocation` olmayan skill açıklamalarıdır. "
                "Bu bayraklı skill'ler slash ile açılır; açıklamaları oturum prompt'una girmez."
            ),
            "",
            f"- enjekte skill: {totals['injected_skills']}",
            f"- enjekte açıklama karakteri: {totals['injected_chars']}",
            f"- ARCHIVE-CANDIDATE olup enjekte edilen: {totals['archive_skills']}",
            f"- arşivlenirse düşen karakter: {totals['archive_chars']}",
            "",
            f"## DRY-RUN ({day})",
            "",
            "Script dosya taşımaz. Aşağıyı bir insan çalıştırırsa geri almak için ters `mv` yeter.",
            "",
            "```sh",
            f"mkdir -p ~/.agents/skills/_archive/{day}",
            *commands,
            "```",
            "",
        ]
    )
    return "\n".join(lines)


def load_events(path: Path | None) -> tuple[dict, str]:
    if path is None:
        return {"reads": [], "assistant": [], "prompts": []}, (
            "events: yok. uses_60d=0. Gerçek sayım için `--events` ver "
            "(archive.calls / archive.prompts / archive.grep çıktısı)."
        )
    payload = json.loads(path.read_text(encoding="utf-8"))
    note = (
        f"events: `{path}` reads={len(payload.get('reads') or [])} "
        f"assistant={len(payload.get('assistant') or [])} "
        f"prompts={len(payload.get('prompts') or [])}."
    )
    return payload, note


def audit(skills_root: Path, extra_root: Path | None, curated_file: Path, events: dict) -> list[dict]:
    agents = load_skills(skills_root, "agents")
    skip = {row["name"] for row in agents}
    extra = load_skills(extra_root, "repo", skip) if extra_root else []
    skills = agents + extra
    curated = curated_names(curated_file.read_text(encoding="utf-8")) if curated_file.is_file() else set()
    usage = count_usage([row["name"] for row in skills], events)
    return build_rows(skills, usage, curated, overlap_names())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skills", type=Path, default=Path.home() / ".agents/skills")
    parser.add_argument("--extra", type=Path, default=Path.home() / "dev/omp-config/skills")
    parser.add_argument(
        "--curated",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "extensions/prompt-snippets/index.ts",
    )
    parser.add_argument("--events", type=Path)
    parser.add_argument("--day", default=ARCHIVE_DAY)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--apply", action="store_true", help="ignored; dry-run only")
    args = parser.parse_args(argv)
    if args.apply:
        print("refusing --apply; dry-run only", file=sys.stderr)
    events, note = load_events(args.events)
    rows = audit(args.skills, args.extra, args.curated, events)
    commands = dry_run_commands(rows, args.skills, args.day)
    report = render_report(rows, commands, note, args.day)
    sys.stdout.write(report)
    if not report.endswith("\n"):
        sys.stdout.write("\n")
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(report if report.endswith("\n") else report + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
