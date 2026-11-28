#!/usr/bin/env python3
"""Classifier fixtures for agents-health. No live session content."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

_PATH = Path(__file__).resolve().parent / "agents-health.py"
_SPEC = importlib.util.spec_from_file_location("agents_health", _PATH)
assert _SPEC and _SPEC.loader
ah = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(ah)


def message(role: str, **fields: object) -> dict:
    body = {"role": role, "timestamp": "2026-11-28T22:00:00Z", **fields}
    return {"type": "message", "timestamp": "2026-11-28T22:00:00Z", "message": body}


def assistant(text: str, **fields: object) -> dict:
    content = [{"type": "text", "text": text}]
    payload: dict[str, object] = {"content": content, "stopReason": "stop"}
    payload.update(fields)
    return message("assistant", **payload)


def tool_result(call_id: str = "c1", name: str = "bash", error: str | None = None) -> dict:
    content = [{"type": "text", "text": error or "ok"}]
    return message("toolResult", toolCallId=call_id, toolName=name, content=content, isError=bool(error))


def assistant_call(name: str, call_id: str = "c1", text: str = "çalışıyorum") -> dict:
    return message(
        "assistant",
        content=[
            {"type": "text", "text": text},
            {"type": "toolCall", "id": call_id, "name": name, "arguments": {}},
        ],
        stopReason="toolUse",
    )


def base(**overrides: object) -> dict:
    snapshot = {
        "working": False,
        "quiet_ms": 11 * 60_000,
        "exited": None,
        "quiet_min": 10,
        "question": False,
        "ask_pending": False,
        "continue": False,
        "last_kind": "assistant",
        "limit": False,
        "herdr_status": None,
        "ledger_verdict": None,
    }
    snapshot.update(overrides)
    return snapshot


class ClassifyTests(unittest.TestCase):
    def test_working(self) -> None:
        self.assertEqual(ah.classify(base(working=True, limit=True, question=True)), "WORKING")

    def test_waiting_on_question(self) -> None:
        summary = ah.summarize_records([assistant("Hangisini seçeyim?")])
        self.assertTrue(summary["question"])
        self.assertEqual(ah.classify(base(**summary)), "WAITING-ON-USER")

    def test_waiting_on_ask_tool(self) -> None:
        summary = ah.summarize_records([assistant_call("ask", text="Seç.")])
        self.assertTrue(summary["ask_pending"])
        self.assertFalse(summary["question"])
        self.assertEqual(ah.classify(base(**summary)), "WAITING-ON-USER")

    def test_stalled_on_tool_result(self) -> None:
        summary = ah.summarize_records([assistant_call("bash", text="bakıyorum"), tool_result()])
        self.assertEqual(summary["last_kind"], "tool_result")
        self.assertEqual(ah.classify(base(**summary)), "STALLED")

    def test_stalled_when_assistant_said_continue(self) -> None:
        summary = ah.summarize_records([assistant("Kaldığım yerden devam edeceğim.")])
        self.assertTrue(summary["continue"])
        self.assertEqual(ah.classify(base(**summary)), "STALLED")

    def test_not_stalled_under_threshold(self) -> None:
        self.assertEqual(ah.classify(base(quiet_ms=10 * 60_000, last_kind="tool_result")), "IDLE")

    def test_limit(self) -> None:
        summary = ah.summarize_records([
            assistant("durdu", errorMessage="usage limit reached for this window", stopReason="error"),
        ])
        self.assertTrue(summary["limit"])
        self.assertIn("usage limit", summary["error"])
        summary["question"] = True
        self.assertEqual(ah.classify(base(**summary)), "LIMIT")

    def test_rate_limit_is_limit(self) -> None:
        summary = ah.summarize_records([
            assistant("durdu", errorMessage="429 too many requests", stopReason="error"),
        ])
        self.assertEqual(ah.classify(base(**summary)), "LIMIT")

    def test_auth_timeout_do_not_force_limit(self) -> None:
        summary = ah.summarize_records([
            assistant("bitti", errorMessage="authentication failed", stopReason="error"),
        ])
        self.assertFalse(summary["limit"])
        self.assertIn("authentication", summary["error"])
        self.assertEqual(ah.classify(base(**summary, quiet_ms=1_000)), "IDLE")
        timeout = ah.summarize_records([tool_result(error="request timeout")])
        self.assertFalse(timeout["limit"])
        self.assertIn("timeout", timeout["error"])

    def test_exited_wins(self) -> None:
        self.assertEqual(ah.classify(base(exited=0, working=True, limit=True)), "EXITED")

    def test_herdr_blocked_is_waiting(self) -> None:
        self.assertEqual(ah.classify(base(herdr_status="blocked", last_kind="tool_result")), "WAITING-ON-USER")

    def test_idle_clean_stop(self) -> None:
        summary = ah.summarize_records([assistant("İş bitti.")])
        self.assertFalse(summary["question"])
        self.assertFalse(summary["continue"])
        self.assertEqual(ah.classify(base(**summary)), "IDLE")


class TailTests(unittest.TestCase):
    def test_tail_does_not_read_whole_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "session.jsonl"
            head = json.dumps({
                "type": "message",
                "message": {"role": "user", "content": "HEAD-MARKER", "timestamp": "2026-11-28T21:00:00Z"},
            })
            tail = json.dumps(assistant("sadece kuyruk"))
            filler = ("x" * 200) + "\n"
            path.write_bytes((head + "\n").encode() + (filler.encode() * 4000) + (tail + "\n").encode())
            self.assertGreater(path.stat().st_size, ah.TAIL_BYTES)
            records, nbytes = ah.read_tail(path, max_bytes=ah.TAIL_BYTES)
            self.assertLessEqual(nbytes, ah.TAIL_BYTES)
            self.assertNotIn("HEAD-MARKER", json.dumps(records))
            summary = ah.summarize_records(records)
            self.assertIn("kuyruk", summary["assistant_text"])

    def test_resume_command_shape(self) -> None:
        self.assertEqual(ah.resume_command(7), "tern send 7 text 'devam' && tern send 7 keys Enter")


class MergeTests(unittest.TestCase):
    def test_ledger_and_herdr_join_without_reading_payload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ledger = root / "ledger"
            terminals = root / "terminals"
            ledger.mkdir()
            terminals.mkdir()
            session = "01a22419-26f7-7498-952a-95fa1a187db7"
            session_file = str(root / f"2026-11-28T22-00-00Z_{session}.jsonl")
            Path(session_file).write_text(json.dumps(assistant("İş bitti.")) + "\n", encoding="utf-8")
            (ledger / f"{session}.json").write_text(json.dumps({
                "session": session,
                "file": session_file,
                "verdict": "RUNNING",
            }), encoding="utf-8")
            (ledger / f"{session}.last-request.json").write_text('{"secret":"nope"}', encoding="utf-8")
            (terminals / "t9.json").write_text(json.dumps({
                "terminalId": "t9",
                "sessionId": session,
                "sessionFile": session_file,
                "title": "Herdr başlık",
            }), encoding="utf-8")
            store = root / "store.json"
            store.write_text(json.dumps({"changed": json.dumps({"t9": {"s": "idle", "at": 1}})}), encoding="utf-8")
            rows, skipped = ah.build_rows(
                {
                    "sessions": [{
                        "tabs": [{
                            "name": "sekme",
                            "blocks": [
                                {"id": 3, "title": "omp", "program": "/usr/bin/bash"},
                                {"id": 8, "title": "", "program": "", "canvas": "canvas:abc"},
                            ],
                        }],
                    }],
                    "panes": [{
                        "pane": 3,
                        "program": "/usr/bin/bash",
                        "title": "omp",
                        "working": True,
                        "quiet_ms": 1000,
                        "exited": None,
                        "omp_session_file": session_file,
                    }],
                },
                ledger=ah.load_ledger_index(ledger),
                herdr=ah.load_herdr_index(terminals, store),
            )
            self.assertEqual(skipped, 1)
            self.assertEqual(rows[0]["verdict"], "WORKING")
            self.assertEqual(rows[0]["ledger"], "RUNNING")
            self.assertEqual(rows[0]["herdr"], "idle")
            self.assertEqual(rows[0]["herdr_terminal"], "t9")
            self.assertIsNone(rows[0]["resume"])
            self.assertNotIn("secret", json.dumps(rows))

    def test_missing_session_file_is_not_stalled(self) -> None:
        rows, _skipped = ah.build_rows(
            {
                "sessions": [{"tabs": [{"number": 2, "name": None, "blocks": [{"id": 9, "title": "gitti", "program": "/usr/bin/bash"}]}]}],
                "panes": [{
                    "pane": 9,
                    "program": "/usr/bin/bash",
                    "title": "gitti",
                    "working": False,
                    "quiet_ms": 20 * 60_000,
                    "exited": None,
                    "omp_session_file": "/tmp/does-not-exist-agents-health.jsonl",
                }],
            },
            quiet_min=10,
            ledger={},
            herdr={},
        )
        self.assertEqual(rows[0]["verdict"], "IDLE")
        self.assertEqual(rows[0]["note"], "oturum dosyası yok")
        self.assertIsNone(rows[0]["resume"])
        self.assertEqual(rows[0]["tab"], "#2")


if __name__ == "__main__":
    unittest.main()
