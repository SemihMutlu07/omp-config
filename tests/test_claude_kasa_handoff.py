"""Claude Code Stop hook: silent derived record, never a block or continuation."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "claude-kasa-handoff.py"
SPEC = importlib.util.spec_from_file_location("claude_kasa_handoff", SCRIPT)
hook = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hook)


def row(role, content):
    return {"type": role, "message": {"role": role, "content": content}}


def tool_use(name, data):
    return {"type": "tool_use", "id": "t", "name": name, "input": data}


def tool_result():
    return [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}]


class DeriveRecordTests(unittest.TestCase):
    def test_first_sentence_activity_and_no_pending_step(self):
        activity = {"files": ["AGENTS.md"], "commands": 2, "tools": 3}
        record = hook.derive_record("**Kural güncellendi.** Testler geçti.\n- ayrıntı", activity)
        self.assertEqual(record, {"done": "Kural güncellendi.", "proof": "dosya: AGENTS.md; komut: 2", "next": "yok"})

    def test_request_to_user_becomes_next(self):
        record = hook.derive_record("Taslak hazır.\nDiff'e bakıp onaylarsan birleştiririm.", {"files": [], "commands": 0, "tools": 1})
        self.assertEqual(record["next"], "Diff'e bakıp onaylarsan birleştiririm.")
        self.assertEqual(record["proof"], "araç çağrısı: 1")

    def test_labeled_lines_win(self):
        record = hook.derive_record("Bitti.\nYaptım: a\nKanıt: b\nSırada: yok", {"files": [], "commands": 0, "tools": 0})
        self.assertEqual(record, {"done": "a", "proof": "b", "next": "yok"})

    def test_activity_stops_at_the_latest_typed_prompt(self):
        entries = [
            row("user", "eski istek"),
            row("assistant", [tool_use("Write", {"file_path": "/x/eski.md"})]),
            row("user", tool_result()),
            row("user", "yeni istek"),
            row("assistant", [tool_use("Edit", {"file_path": "/x/yeni.md"}), tool_use("Bash", {"command": "ls"})]),
            row("user", tool_result()),
            row("assistant", [{"type": "text", "text": "Yeni dosya düzeldi."}]),
        ]
        self.assertEqual(hook.turn_activity(entries), {"files": ["/x/yeni.md"], "commands": 1, "tools": 2})


class HookRunTests(unittest.TestCase):
    def run_hook(self, entries):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Kasa"
            (root / "handoff").mkdir(parents=True)
            transcript = Path(tmp) / "t.jsonl"
            transcript.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in entries), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(SCRIPT)],
                input=json.dumps({"transcript_path": str(transcript), "stop_hook_active": False}),
                capture_output=True,
                text=True,
                env={**os.environ, "KASA_ROOT": str(root)},
                check=True,
            )
            path = root / "handoff" / f"{datetime.now():%Y-%m-%d}.md"
            return result.stdout, path.read_text(encoding="utf-8") if path.exists() else None

    def test_tool_turn_without_labels_writes_and_prints_nothing(self):
        stdout, text = self.run_hook([
            row("user", "kuralı düzelt"),
            row("assistant", [tool_use("Edit", {"file_path": "AGENTS.md"})]),
            row("user", tool_result()),
            row("assistant", [{"type": "text", "text": "Kural düzeldi. Senden bir şey gerekmiyor."}]),
        ])
        self.assertEqual(stdout, "")
        self.assertIn("[claude] Yaptım: Kural düzeldi. | Kanıt: dosya: AGENTS.md | Sırada: yok", text)

    def test_chat_turn_writes_nothing(self):
        stdout, text = self.run_hook([row("user", "selam"), row("assistant", [{"type": "text", "text": "Selam."}])])
        self.assertEqual(stdout, "")
        self.assertIsNone(text)


if __name__ == "__main__":
    unittest.main()
