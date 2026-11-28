#!/usr/bin/env python3
"""Read-only Tern/OMP agent health table.

Merges `tern inspect --json` with the agent-ledger status file and the Herdr
terminal/agent store when those files exist. Tails each pane's OMP session
JSONL from the end. Does not send keys, restart panes, or write state.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

TAIL_BYTES = 512 * 1024
VERDICTS = ("WORKING", "WAITING-ON-USER", "STALLED", "LIMIT", "EXITED", "IDLE")

LIMIT_RE = re.compile(
    r"usage[ _-]?limit|quota(?: exceeded)?|rate[ _-]?limit|too many requests|\b429\b",
    re.IGNORECASE,
)
AUTH_RE = re.compile(
    r"\b401\b|\b403\b|unauthori[sz]ed|invalid api key|authentication failed|auth(?:entication)? error",
    re.IGNORECASE,
)
TIMEOUT_RE = re.compile(r"timed?\s*out|\btimeout\b", re.IGNORECASE)
ERROR_RE = re.compile(
    "|".join((LIMIT_RE.pattern, AUTH_RE.pattern, TIMEOUT_RE.pattern)),
    re.IGNORECASE,
)
CONTINUE_RE = re.compile(
    r"(?:"
    r"\bdevam ed(?:eceğim|iyorum|erim|elim)\b"
    r"|\bkaldığım yerden\b"
    r"|\bi(?:'|’)ll continue\b"
    r"|\bi will continue\b"
    r"|\bcontinuing\b"
    r"|\bkeep going\b"
    r"|\bsonra devam\b"
    r")",
    re.IGNORECASE,
)
SESSION_ID_RE = re.compile(
    r"(?P<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$",
    re.IGNORECASE,
)


def ledger_dir() -> Path:
    state = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(state) / "omp-cockpit" / "ledger"


def herdr_terminals_dir() -> Path:
    return Path.home() / ".omp" / "agent" / "herdr-terminals"


def herdr_store_path() -> Path:
    return Path.home() / ".config" / "herdr-app" / "data" / "agents" / "store.json"


def one_line(text: object, limit: int = 80) -> str:
    flat = " ".join(str(text or "").split())
    if len(flat) <= limit:
        return flat
    return flat[: limit - 1] + "…"


def session_id_of(path: str | None) -> str | None:
    if not path:
        return None
    match = SESSION_ID_RE.search(path.replace("\\", "/"))
    return match.group("id") if match else None


def is_exited(value: object) -> bool:
    return value is not None and value is not False and value != ""


def read_tail(path: Path, max_bytes: int = TAIL_BYTES) -> tuple[list[dict[str, Any]], int]:
    """Read at most max_bytes from the end. Never reads a larger prefix."""
    size = path.stat().st_size
    with path.open("rb") as handle:
        start = max(0, size - max_bytes)
        handle.seek(start)
        raw = handle.read(max_bytes)
    if len(raw) > max_bytes:
        raw = raw[:max_bytes]
    text = raw.decode("utf-8", "replace")
    if start > 0:
        cut = text.find("\n")
        text = text[cut + 1 :] if cut >= 0 else ""
    records: list[dict[str, Any]] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            records.append(obj)
    return records, len(raw)


def _blocks(content: object) -> list[dict[str, Any]]:
    if isinstance(content, dict):
        return [content]
    if isinstance(content, list):
        return [item for item in content if isinstance(item, dict)]
    return []


def text_blocks(content: object, *, include_thinking: bool = False) -> str:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for block in _blocks(content):
        kind = block.get("type")
        if kind == "thinking" and not include_thinking:
            continue
        if kind in ("text", "thinking", None) or "text" in block:
            text = block.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text)
    return "\n".join(parts)


def tool_calls(content: object) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for block in _blocks(content):
        if block.get("type") in ("toolCall", "tool_use", "tool_call"):
            found.append(block)
    return found


def message_of(record: dict[str, Any]) -> dict[str, Any] | None:
    message = record.get("message")
    if isinstance(message, dict) and message.get("role"):
        return message
    if record.get("role"):
        return record
    return None


def stamp_of(record: dict[str, Any], message: dict[str, Any] | None) -> str | None:
    for source in (message or {}, record):
        for key in ("timestamp", "ts", "time"):
            value = source.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def short_stamp(value: str | None) -> str:
    if not value:
        return "-"
    text = value.replace("Z", "")
    if "T" in text:
        clock = text.split("T", 1)[1]
        return clock[:8]
    return text[:8]


def is_question(text: str) -> bool:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return False
    last = lines[-1].rstrip()
    return last.endswith("?") or last.endswith("？")


def said_continue(text: str) -> bool:
    return bool(CONTINUE_RE.search(text))


def error_snippet(text: str) -> str | None:
    match = ERROR_RE.search(text)
    if not match:
        return None
    start = max(0, match.start() - 24)
    return one_line(text[start:], 80)


def is_limit_text(text: str | None) -> bool:
    return bool(text and LIMIT_RE.search(text))


def summarize_records(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Fold a JSONL tail into the fields the classifier needs."""
    open_calls: dict[str, str] = {}
    last_user: str | None = None
    last_assistant: str | None = None
    last_assistant_text = ""
    last_kind = "none"
    error: str | None = None
    saw_assistant = False

    for record in records:
        if record.get("type") in ("custom", "custom_message"):
            continue
        message = message_of(record)
        if not message:
            continue
        role = str(message.get("role") or "")
        stamp = stamp_of(record, message)
        if role == "user":
            last_user = stamp or last_user
            last_kind = "user"
            saw_assistant = False
            continue
        if role == "assistant":
            saw_assistant = True
            last_assistant = stamp or last_assistant
            last_assistant_text = text_blocks(message.get("content"))
            last_kind = "assistant"
            err = message.get("errorMessage")
            if isinstance(err, str) and err.strip():
                snippet = error_snippet(err) or one_line(err, 80)
                if snippet:
                    error = snippet
            elif message.get("stopReason") == "error":
                snippet = error_snippet(last_assistant_text)
                if snippet:
                    error = snippet
            for call in tool_calls(message.get("content")):
                call_id = str(call.get("id") or call.get("toolCallId") or "")
                name = str(call.get("name") or call.get("toolName") or "tool")
                if call_id:
                    open_calls[call_id] = name
                else:
                    open_calls[f"anon:{name}:{len(open_calls)}"] = name
                last_kind = "tool_call"
            continue
        if role in ("toolResult", "tool_result"):
            call_id = str(message.get("toolCallId") or message.get("tool_call_id") or "")
            if call_id:
                open_calls.pop(call_id, None)
            last_kind = "tool_result"
            if message.get("isError") or message.get("is_error"):
                snippet = error_snippet(text_blocks(message.get("content"), include_thinking=True))
                if snippet:
                    error = snippet
            continue
        last_kind = role or last_kind

    pending = list(dict.fromkeys(open_calls.values()))
    return {
        "last_user": last_user,
        "last_assistant": last_assistant,
        "assistant_text": last_assistant_text,
        "question": is_question(last_assistant_text),
        "continue": said_continue(last_assistant_text),
        "pending": pending,
        "ask_pending": "ask" in pending,
        "last_kind": last_kind if saw_assistant or last_kind != "assistant" else last_kind,
        "error": error,
        "limit": is_limit_text(error) or is_limit_text(last_assistant_text),
    }


def classify(snapshot: dict[str, Any]) -> str:
    """Map one pane snapshot to a verdict. Pure; does not touch disk."""
    if is_exited(snapshot.get("exited")):
        return "EXITED"
    if snapshot.get("working") is True:
        return "WORKING"
    if snapshot.get("limit"):
        return "LIMIT"
    herdr = str(snapshot.get("herdr_status") or "")
    ledger = str(snapshot.get("ledger_verdict") or "")
    waiting = bool(snapshot.get("question") or snapshot.get("ask_pending"))
    if herdr == "blocked" or ledger == "WAITING_FOR_INPUT":
        waiting = True
    if waiting:
        return "WAITING-ON-USER"
    quiet_ms = snapshot.get("quiet_ms")
    threshold = float(snapshot.get("quiet_min", 10)) * 60_000
    quiet_over = isinstance(quiet_ms, (int, float)) and quiet_ms > threshold
    last_kind = snapshot.get("last_kind")
    stalled_tail = last_kind == "tool_result" or bool(snapshot.get("continue"))
    if snapshot.get("working") is False and quiet_over and stalled_tail:
        return "STALLED"
    return "IDLE"


def resume_command(pane_id: object) -> str:
    block = str(pane_id)
    return f"tern send {block} text 'devam' && tern send {block} keys Enter"


def load_json(path: Path) -> Any | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def load_ledger_index(directory: Path | None = None) -> dict[str, dict[str, Any]]:
    root = directory or ledger_dir()
    index: dict[str, dict[str, Any]] = {}
    if not root.is_dir():
        return index
    for path in root.glob("*.json"):
        if path.name.endswith(".last-request.json"):
            continue
        data = load_json(path)
        if not isinstance(data, dict):
            continue
        session = str(data.get("session") or path.name.removesuffix(".json"))
        index[session] = data
        file_path = data.get("file")
        if isinstance(file_path, str) and file_path:
            index[file_path] = data
    return index


def load_herdr_index(
    terminals: Path | None = None,
    store: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Index by session file path and session id. Read-only."""
    statuses: dict[str, str] = {}
    raw = load_json(store or herdr_store_path())
    if isinstance(raw, dict):
        changed = raw.get("changed")
        if isinstance(changed, str):
            try:
                changed = json.loads(changed)
            except json.JSONDecodeError:
                changed = None
        if isinstance(changed, dict):
            for key, value in changed.items():
                if isinstance(value, dict) and isinstance(value.get("s"), str):
                    statuses[str(key)] = value["s"]
    index: dict[str, dict[str, Any]] = {}
    root = terminals or herdr_terminals_dir()
    if not root.is_dir():
        return index
    for path in root.glob("*.json"):
        data = load_json(path)
        if not isinstance(data, dict):
            continue
        terminal = str(data.get("terminalId") or path.stem)
        row = {
            "terminal": terminal,
            "status": statuses.get(terminal),
            "session_id": data.get("sessionId"),
            "title": data.get("title"),
        }
        session_file = data.get("sessionFile")
        if isinstance(session_file, str) and session_file:
            index[session_file] = row
        session_id = data.get("sessionId")
        if isinstance(session_id, str) and session_id:
            index[session_id] = row
    return index


def _tab_index(inspect: dict[str, Any]) -> dict[int, dict[str, Any]]:
    found: dict[int, dict[str, Any]] = {}
    for session in inspect.get("sessions") or []:
        if not isinstance(session, dict):
            continue
        for tab in session.get("tabs") or []:
            if not isinstance(tab, dict):
                continue
            label = tab.get("name") or f"#{tab.get('number')}"
            for block in tab.get("blocks") or []:
                if isinstance(block, dict) and isinstance(block.get("id"), int):
                    found[block["id"]] = {"tab": str(label), "block": block}
    return found


def _program_name(program: object) -> str:
    text = str(program or "").strip()
    if not text:
        return "-"
    return Path(text).name or text


def build_rows(
    inspect: dict[str, Any],
    *,
    quiet_min: float = 10,
    ledger: dict[str, dict[str, Any]] | None = None,
    herdr: dict[str, dict[str, Any]] | None = None,
    tail_reader=read_tail,
) -> tuple[list[dict[str, Any]], int]:
    tabs = _tab_index(inspect)
    ledger = ledger if ledger is not None else {}
    herdr = herdr if herdr is not None else {}
    rows: list[dict[str, Any]] = []
    seen: set[int] = set()
    skipped = 0
    for pane in inspect.get("panes") or []:
        if not isinstance(pane, dict):
            continue
        pane_id = pane.get("pane")
        if isinstance(pane_id, int):
            seen.add(pane_id)
        meta = tabs.get(pane_id) if isinstance(pane_id, int) else None
        block = (meta or {}).get("block") or {}
        session_file = pane.get("omp_session_file") or block.get("omp_session_file")
        if not isinstance(session_file, str):
            session_file = None
        summary: dict[str, Any] = {
            "last_user": None,
            "last_assistant": None,
            "assistant_text": "",
            "question": False,
            "continue": False,
            "pending": [],
            "ask_pending": False,
            "last_kind": "none",
            "error": None,
            "limit": False,
        }
        note = None
        if session_file:
            path = Path(session_file)
            if path.is_file():
                try:
                    records, _nbytes = tail_reader(path)
                    summary = summarize_records(records)
                except OSError as exc:
                    note = one_line(f"tail okunamadı: {exc}", 80)
            else:
                note = "oturum dosyası yok"
        session = session_id_of(session_file)
        ledger_row = None
        if session and session in ledger:
            ledger_row = ledger[session]
        elif session_file and session_file in ledger:
            ledger_row = ledger[session_file]
        herdr_row = None
        if session_file and session_file in herdr:
            herdr_row = herdr[session_file]
        elif session and session in herdr:
            herdr_row = herdr[session]
        ledger_verdict = ledger_row.get("verdict") if isinstance(ledger_row, dict) else None
        herdr_status = herdr_row.get("status") if isinstance(herdr_row, dict) else None
        snapshot = {
            "working": pane.get("working"),
            "quiet_ms": pane.get("quiet_ms"),
            "exited": pane.get("exited", block.get("exited")),
            "quiet_min": quiet_min,
            "herdr_status": herdr_status,
            "ledger_verdict": ledger_verdict,
            **summary,
        }
        verdict = classify(snapshot)
        quiet_ms = pane.get("quiet_ms")
        quiet = round(quiet_ms / 60_000, 1) if isinstance(quiet_ms, (int, float)) else None
        title = pane.get("title") or block.get("title") or ""
        if isinstance(herdr_row, dict) and not title:
            title = herdr_row.get("title") or ""
        row = {
            "id": pane_id,
            "tab": (meta or {}).get("tab") or "-",
            "title": one_line(title, 120),
            "program": _program_name(pane.get("program") or block.get("program")),
            "working": pane.get("working"),
            "quiet_min": quiet,
            "last_user": summary.get("last_user"),
            "last_assistant": summary.get("last_assistant"),
            "pending": ",".join(summary.get("pending") or []) or "-",
            "error": summary.get("error"),
            "verdict": verdict,
            "ledger": ledger_verdict,
            "herdr": herdr_status,
            "herdr_terminal": herdr_row.get("terminal") if isinstance(herdr_row, dict) else None,
            "session": session,
            "note": note,
            "resume": resume_command(pane_id) if verdict == "STALLED" and pane_id is not None else None,
        }
        rows.append(row)
    for block_id, meta in tabs.items():
        if block_id in seen:
            continue
        block = meta["block"]
        program = str(block.get("program") or "")
        canvas = block.get("canvas")
        if not program and canvas:
            skipped += 1
            continue
        if not is_exited(block.get("exited")) and not program:
            skipped += 1
            continue
        verdict = "EXITED" if is_exited(block.get("exited")) else "IDLE"
        rows.append(
            {
                "id": block_id,
                "tab": meta["tab"],
                "title": one_line(block.get("title") or "", 120),
                "program": _program_name(program),
                "working": None,
                "quiet_min": None,
                "last_user": None,
                "last_assistant": None,
                "pending": "-",
                "error": None,
                "verdict": verdict,
                "ledger": None,
                "herdr": None,
                "herdr_terminal": None,
                "session": None,
                "note": "pane kaydı yok",
                "resume": None,
            }
        )
    return rows, skipped


def format_table(rows: list[dict[str, Any]], skipped: int) -> str:
    headers = ("id", "sekme", "başlık", "prog", "ç", "sessiz", "kullanıcı", "asistan", "bekleyen", "hata", "karar")
    body: list[tuple[str, ...]] = []
    for row in rows:
        work = "-" if row["working"] is None else ("evet" if row["working"] else "hayır")
        quiet = "-" if row["quiet_min"] is None else f"{row['quiet_min']:.1f}"
        body.append(
            (
                str(row["id"]),
                one_line(row["tab"], 18),
                one_line(row["title"], 32),
                one_line(row["program"], 10),
                work,
                quiet,
                short_stamp(row["last_user"]),
                short_stamp(row["last_assistant"]),
                one_line(row["pending"], 12),
                one_line(row["error"] or "-", 28),
                row["verdict"],
            )
        )
    widths = [len(item) for item in headers]
    for line in body:
        for index, cell in enumerate(line):
            widths[index] = max(widths[index], len(cell))
    def fmt(cells: tuple[str, ...]) -> str:
        return "  ".join(cell.ljust(widths[index]) for index, cell in enumerate(cells))
    lines = [fmt(headers), fmt(tuple("-" * width for width in widths))]
    lines.extend(fmt(line) for line in body)
    extras = []
    for row in rows:
        bits = []
        if row.get("ledger"):
            bits.append(f"ledger={row['ledger']}")
        if row.get("herdr"):
            terminal = row.get("herdr_terminal") or "?"
            bits.append(f"herdr={row['herdr']}@{terminal}")
        if row.get("note"):
            bits.append(str(row["note"]))
        if bits:
            extras.append(f"{row['id']}: " + " ".join(bits))
    if extras:
        lines.append("")
        lines.extend(extras)
    resumes = [row["resume"] for row in rows if row.get("resume")]
    lines.append("")
    if resumes:
        lines.append("devam adayları (çalıştırılmadı):")
        lines.extend(resumes)
    else:
        lines.append("devam adayı yok")
    if skipped:
        lines.append(f"atlandı: {skipped} tuval/dosya bloğu")
    return "\n".join(lines)


def inspect_live(timeout: float = 15) -> dict[str, Any]:
    result = subprocess.run(
        ["tern", "inspect", "--json"],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if result.returncode != 0:
        detail = one_line(result.stderr or result.stdout or "tern inspect başarısız", 200)
        raise SystemExit(f"tern inspect başarısız: {detail}")
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"tern inspect JSON okunamadı: {exc}") from exc
    if not isinstance(data, dict):
        raise SystemExit("tern inspect JSON nesne değil")
    return data


def report(inspect: dict[str, Any], quiet_min: float, as_json: bool) -> str:
    rows, skipped = build_rows(
        inspect,
        quiet_min=quiet_min,
        ledger=load_ledger_index(),
        herdr=load_herdr_index(),
    )
    if as_json:
        return json.dumps({"rows": rows, "skipped_blocks": skipped, "quiet_min": quiet_min}, ensure_ascii=False, indent=2)
    return format_table(rows, skipped)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Salt okunur Tern/OMP ajan sağlık tablosu. Tuş göndermez, dosya yazmaz.",
    )
    parser.add_argument("--json", action="store_true", help="tabloyu JSON yaz")
    parser.add_argument("--quiet-min", type=float, default=10, help="STALLED eşiği, dakika (varsayılan 10)")
    args = parser.parse_args(argv)
    if args.quiet_min < 0:
        parser.error("--quiet-min negatif olamaz")
    text = report(inspect_live(), args.quiet_min, args.json)
    sys.stdout.write(text)
    if not text.endswith("\n"):
        sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
