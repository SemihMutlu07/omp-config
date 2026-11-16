#!/usr/bin/env python3
"""Claude Code Stop hook: write a silent turn record into today's Kasa handoff.

The reply has no required format. The hook reads the transcript and derives the
record itself: the first sentence of the last answer (`Yaptım`), the files written
and commands run since the last user prompt (`Kanıt`), and the last sentence when it
asks the user for something (`Sırada`, otherwise `yok`). Labeled lines in the answer
still win. The record goes into the marked block near the top of
``$KASA_ROOT/handoff/YYYY-MM-DD.md``, which Kasa context injects at the next session
start. The hook never blocks the session and never asks for a continuation turn.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

BEGIN = "<!-- kasa-handoff:auto:begin -->"
END = "<!-- kasa-handoff:auto:end -->"
ENTRY_CLIP = 240
INTENT_KEEP = 2
BLOCK_BUDGET = 1000
ENTRY_BYTES = 450
NEXT_BYTES = 200
FILE_KEEP = 4
ASKS_USER = re.compile(
    r"(\?\s*$|\bsen(den|in|i)?\b|\bsana\b|semih|onay|karar|istersen|cihaz|telefon|iphone|giri[şs] yap|şifre|token)",
    re.IGNORECASE,
)
NOTHING_PENDING = re.compile(r"(gerekmiyor|gerek yok|bekleyen (bir )?(şey|iş) yok|senden bir şey yok)", re.IGNORECASE)
WRITE_TOOLS = {"Edit", "MultiEdit", "Write", "NotebookEdit"}
LABELS = (("Yaptım:", "done"), ("Kanıt:", "proof"), ("Sırada:", "next"))


def text_of(content: object) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for part in content:
        if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str):
            parts.append(part["text"])
    return "\n".join(parts)


def rows(transcript: Path) -> list[dict]:
    out = []
    try:
        with transcript.open(encoding="utf-8") as handle:
            for line in handle:
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(row, dict):
                    out.append(row)
    except OSError:
        return []
    return out


def last_assistant_text(entries: list[dict]) -> str:
    for entry in reversed(entries):
        message = entry.get("message") if isinstance(entry.get("message"), dict) else entry
        if message.get("role") == "assistant":
            return text_of(message.get("content"))
    return ""


def turn_activity(entries: list[dict]) -> dict:
    """Files written and commands run since the latest typed user prompt."""
    files: list[str] = []
    commands = 0
    tools = 0
    for entry in reversed(entries):
        message = entry.get("message") if isinstance(entry.get("message"), dict) else entry
        content = message.get("content")
        role = message.get("role")
        if role == "user":
            is_result = isinstance(content, list) and any(
                isinstance(part, dict) and part.get("type") == "tool_result" for part in content
            )
            if not is_result and text_of(content).strip():
                break
        elif role == "assistant" and isinstance(content, list):
            for part in content:
                if not (isinstance(part, dict) and part.get("type") == "tool_use"):
                    continue
                tools += 1
                data = part.get("input") if isinstance(part.get("input"), dict) else {}
                if isinstance(data.get("command"), str):
                    commands += 1
                path = data.get("file_path") or data.get("notebook_path") or data.get("path")
                if part.get("name") in WRITE_TOOLS and isinstance(path, str) and path not in files:
                    files.insert(0, path)
    return {"files": files, "commands": commands, "tools": tools}


def parse_block(text: str) -> dict[str, str] | None:
    found: dict[str, str] = {}
    for raw in text.splitlines():
        line = re.sub(r"^\s*[-*]\s+", "", raw).replace("**", "").strip()
        for label, key in LABELS:
            if line.startswith(label):
                found[key] = re.sub(r"\s+", " ", line[len(label):]).strip()[:ENTRY_CLIP]
    if not all(found.get(key) for key in ("done", "proof", "next")):
        return None
    return found


def plain(line: str) -> str:
    line = re.sub(r"^\s*(#+|[-*>]|\d+[.)])\s+", "", line)
    line = re.sub(r"\*\*|__|`", "", line)
    return re.sub(r"\s+", " ", line).strip()


def sentences(text: str) -> list[str]:
    """Sentences of a reply, markdown stripped, code fences skipped."""
    out: list[str] = []
    fenced = False
    for raw in text.splitlines():
        if re.match(r"^\s*```", raw):
            fenced = not fenced
            continue
        if fenced:
            continue
        line = plain(raw)
        if not line:
            continue
        out.extend(part.strip() for part in re.split(r"(?<=[.!?…])\s+", line) if part.strip())
    return out


def clip(text: str) -> str:
    return text if len(text) <= ENTRY_CLIP else text[: ENTRY_CLIP - 1] + "…"


def describe_activity(activity: dict) -> str:
    parts = []
    files = activity.get("files") or []
    if files:
        shown = files[-FILE_KEEP:]
        more = len(files) - len(shown)
        parts.append("dosya: " + ", ".join(shown) + (f" (+{more})" if more > 0 else ""))
    if activity.get("commands"):
        parts.append(f"komut: {activity['commands']}")
    if not parts:
        parts.append(f"araç çağrısı: {activity['tools']}" if activity.get("tools") else "araç kaydı yok")
    return clip("; ".join(parts))


def derive_record(text: str, activity: dict) -> dict[str, str] | None:
    """Labeled lines win; otherwise derive the record from the reply and the run."""
    labeled = parse_block(text)
    if labeled:
        return labeled
    items = sentences(text)
    if not items:
        return None
    last = items[-1] if len(items) > 1 else ""
    return {
        "done": clip(items[0]),
        "proof": describe_activity(activity),
        "next": clip(last) if last and ASKS_USER.search(last) and not NOTHING_PENDING.search(last) else "yok",
    }


def clamp_bytes(line: str, limit: int) -> str:
    """Cut to a UTF-8 byte cap on a character boundary."""
    if len(line.encode("utf-8")) <= limit:
        return line
    out = ""
    for char in line:
        if len((out + char).encode("utf-8")) > limit - 3:
            break
        out += char
    return out + "…"


def format_entry(block: dict[str, str], now: datetime, agent: str) -> str:
    """Over budget, Yaptım and Kanıt shrink first: the next session acts on Sırada."""
    head = f"- {now:%H:%M} [{agent}] Yaptım: "
    nxt = clamp_bytes(block["next"], NEXT_BYTES)
    room = ENTRY_BYTES - len(f"{head} | Kanıt:  | Sırada: {nxt}".encode("utf-8"))
    proof = clamp_bytes(block["proof"], max(room - len(block["done"].encode("utf-8")), room // 2))
    done = clamp_bytes(block["done"], room - len(proof.encode("utf-8")))
    return clamp_bytes(f"{head}{done} | Kanıt: {proof} | Sırada: {nxt}", ENTRY_BYTES)


def fit(lines: list[str]) -> list[str]:
    """Newest first. The newest line never drops; old closings drop before intents."""
    def is_intent(line: str) -> bool:
        return "] Niyet: " in line

    kept: list[str] = []
    intents = 0
    for line in lines:
        if is_intent(line):
            intents += 1
            if intents > INTENT_KEEP:
                continue
        kept.append(line)
    while len(kept) > 1 and len("\n".join(kept).encode("utf-8")) > BLOCK_BUDGET:
        drop = next((i for i in range(len(kept) - 1, 0, -1) if not is_intent(kept[i])), len(kept) - 1)
        del kept[drop]
    return kept


def apply_entry(file_text: str, entry: str) -> str:
    existing = re.search(re.escape(BEGIN) + r"[\s\S]*?" + re.escape(END), file_text)
    earlier = [line for line in existing.group(0).split("\n") if line.startswith("- ")] if existing else []
    if earlier and earlier[0] == entry:
        return file_text
    fresh = f"{BEGIN}\n" + "\n".join(fit([entry, *earlier])) + f"\n{END}"
    if existing:
        return file_text[: existing.start()] + fresh + file_text[existing.end():]
    frontmatter = re.match(r"^---\n[\s\S]*?\n---\n", file_text)
    if frontmatter:
        head = file_text[: frontmatter.end()]
        tail = file_text[frontmatter.end():].lstrip("\n")
        return f"{head}\n{fresh}\n\n{tail}"
    return f"{fresh}\n" if not file_text else f"{fresh}\n\n{file_text}"


def seed(now: datetime) -> str:
    date = f"{now:%Y-%m-%d}"
    return (
        f"---\ntitle: Devir — {date}\ndate: {date}\nstatus: handoff\n"
        f"epistemic: measured\ntags: [handoff, claude]\n---\n"
    )


def acquire_lock(lock: Path):
    """Same mkdir lock as extensions/kasa-handoff/index.ts; a lock older than 10 s is stale."""
    deadline = time.time() + 3
    while True:
        try:
            lock.mkdir()
            return lock
        except FileExistsError:
            try:
                if time.time() - lock.stat().st_mtime > 10:
                    lock.rmdir()
                    continue
            except FileNotFoundError:
                continue
            if time.time() > deadline:
                return None
            time.sleep(0.025)


def write_entry(root: Path, block: dict[str, str], now: datetime) -> bool:
    handoff = root / "handoff"
    if not handoff.is_dir():
        return False
    lock = acquire_lock(handoff / ".kasa-handoff.lock")
    try:
        path = handoff / f"{now:%Y-%m-%d}.md"
        before = path.read_text(encoding="utf-8") if path.is_file() else seed(now)
        after = apply_entry(before, format_entry(block, now, "claude"))
        if after == before:
            return False
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=handoff, prefix=".kasa-handoff-", delete=False) as handle:
            handle.write(after)
            temp = Path(handle.name)
        temp.replace(path)
        return True
    finally:
        if lock:
            lock.rmdir()


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        return 0
    transcript = payload.get("transcript_path")
    if not isinstance(transcript, str) or not transcript:
        return 0
    entries = rows(Path(transcript))
    text = last_assistant_text(entries)
    if not text:
        return 0
    activity = turn_activity(entries)
    if not parse_block(text) and not activity["tools"]:
        return 0
    record = derive_record(text, activity)
    if not record:
        return 0
    try:
        write_entry(Path(os.environ.get("KASA_ROOT", Path.home() / "Kasa")), record, datetime.now())
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
