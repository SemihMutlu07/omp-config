"""Repeated user keys from Kasa session headers. Keys only, never full text."""
import importlib.util
import json
import tempfile
import unittest
import os
import subprocess
import sys
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("kasa_repeats", ROOT / "scripts" / "kasa-repeats.py")
repeats = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(repeats)

TAIL = "ZZZUNIQUEBEYONDFORTYMARKER"
TIMESTAMP = "2026-11-04T12:00:00.000Z"

def event(role: str, text: str, timestamp: str = TIMESTAMP) -> str:
    payload = {"role": role, "timestamp": timestamp, "text": text}
    body = "BODYSECRETNOTINLINE1 " + TAIL
    return "<!-- kasa " + json.dumps(payload, ensure_ascii=False) + " -->\n" + body + "\n"


def write_turn(directory: Path, name: str, role: str, text: str, **extra) -> None:
    payload = {"role": role, "timestamp": TIMESTAMP, "text": text, **extra}
    header = "<!-- kasa " + json.dumps(payload, ensure_ascii=False) + " -->\n"
    (directory / name).write_text(header + "BODYSECRETNOTINLINE1\n", encoding="utf-8")


class KasaRepeatsTests(unittest.TestCase):
    def test_five_files_counts_role_truncation_and_malformed(self):
        texts = [
            ("Tekrarşı! " * 8) + TAIL + " napiyorduk",
            ("TEKRARŞı " * 8) + TAIL + " NAPIYORDUK",
            ("tekrarşı-" * 8) + TAIL + " devam",
        ]
        key = "tekrarşıtekrarşıtekrarşıtekrarşıtekrarşı"
        week = "2026-W45"

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            files = {
                "e-1.md": event("user", texts[0]),
                "e-2.md": event("user", texts[1]),
                "e-3.md": event("user", texts[2]),
                "e-4.md": event("assistant", texts[0]),
                "e-5.md": "<!-- kasa {not-json " + TAIL + "} -->\n" + TAIL + "\n",
            }
            for name, content in files.items():
                (session / name).write_text(content, encoding="utf-8")

            output = self.run_cli(root, "--since", "2026-11-01")
            json_output = self.run_cli(root, "--since", "2026-11-01", "--json")

        parsed = json.loads(json_output)
        day = repeats.parse_timestamp(TIMESTAMP).date().isoformat()
        provenance = [
            {"path": f"_vault/sessions/s1/e-{i}.md", "date": day} for i in (1, 2, 3)
        ]
        self.assertEqual(parsed["nudge_total"], 3)
        self.assertEqual(parsed["rows"], [{"week": week, "key": key, "count": 3, "provenance": provenance}])
        self.assertIn(f"provenance: _vault/sessions/s1/e-1.md {day}", output)
        for rendered in (output, json_output):
            self.assertNotIn(TAIL, rendered)
            self.assertNotIn("BODYSECRETNOTINLINE1", rendered)
            self.assertNotIn("napiyorduk", rendered.lower())
            self.assertNotIn(texts[0], rendered)

    def test_top_15_drops_below_three(self):
        counts = {("2026-W45", f"k{i:02d}"): 3 for i in range(16)}
        counts[("2026-W45", "low")] = 2
        counts[("2026-W44", "high")] = 9
        rows = repeats.select_rows(counts)
        self.assertEqual(len(rows), 15)
        self.assertEqual(rows[0], {"week": "2026-W44", "key": "high", "count": 9})
        self.assertNotIn("low", [row["key"] for row in rows])
        self.assertNotIn("k15", [row["key"] for row in rows])

    def test_injected_context_does_not_count_as_a_request_or_nudge(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = Path(tmp) / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            texts = [
                "<project-context>devam</project-context>Aynı talep",
                "<system-reminder>continue</system-reminder>Aynı talep",
                "<attachment name='a'>go on</attachment>Aynı talep",
                "<attachment>devam",
                "Kasa reference data: devam",
                "RFC 2119 keywords: continue",
            ]
            for i, text in enumerate(texts):
                (session / f"e-{i}.md").write_text(event("user", text), encoding="utf-8")
            report = json.loads(self.run_cli(Path(tmp), "--since", "2026-11-01", "--json"))
        day = repeats.parse_timestamp(TIMESTAMP).date().isoformat()
        self.assertEqual(report["rows"], [{
            "week": "2026-W45",
            "key": "aynıtalep",
            "count": 3,
            "provenance": [
                {"path": f"_vault/sessions/s1/e-{i}.md", "date": day} for i in range(3)
            ],
        }])

    def test_since_and_iso_week_share_the_local_timezone(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = Path(tmp) / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            for i in range(3):
                (session / f"e-{i}.md").write_text(
                    event("user", "Devam", "2026-11-01T22:30:00Z"), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-B", str(ROOT / "scripts/kasa-repeats.py"),
                 "--root", tmp, "--since", "2026-11-02", "--json"],
                env={**os.environ, "TZ": "Europe/Istanbul"},
                capture_output=True, text=True, check=True,
            )
        report = json.loads(proc.stdout)
        self.assertEqual(report["rows"], [{
            "week": "2026-W45",
            "key": "devam",
            "count": 3,
            "provenance": [
                {"path": f"_vault/sessions/s1/e-{i}.md", "date": "2026-11-02"} for i in range(3)
            ],
        }])
        self.assertEqual(report["nudge_total"], 3)

    def test_intents_wrappers_keep_the_following_request(self):
        wrapped = (
            "önce fix şunu\n"
            "[System Instructions]\n"
            "You are omp's trusted coding assistant.\n"
            "RFC 2119 keywords: MUST\n"
            "<system-reminder>say ok</system-reminder>\n"
            "<system-notice>ask-pocock preamble</system-notice>\n"
            "Read skill://ask-pocock/SKILL.md and follow it for this task.\n"
            "sonra da fix\n"
        )
        self.assertIn("önce fix şunu", repeats.intent_text(wrapped))
        self.assertIn("sonra da fix", repeats.intent_text(wrapped))
        self.assertNotIn("ask-pocock", repeats.intent_text(wrapped))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            for i in range(3):
                write_turn(session, f"e-{i}.md", "user", wrapped)
            default = json.loads(self.run_cli(root, "--since", "2026-11-01", "--json"))
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--intents", "--json"))
            rendered = json.dumps(report)
        self.assertNotIn("candidates", default)
        self.assertEqual(default["rows"], [])
        self.assertEqual(report["writes_skills"], False)
        self.assertEqual(report["candidates"][0]["operation"], "fix")
        self.assertEqual(report["candidates"][0]["count"], 3)
        self.assertNotIn("ask-pocock", rendered)
        self.assertNotIn("say ok", rendered)
        self.assertNotIn("RFC 2119", rendered)
        self.assertNotIn(wrapped, rendered)

    def test_intents_excludes_delegated_metadata_when_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            write_turn(session, "e-user.md", "user", "fix the build")
            write_turn(session, "e-user-2.md", "user", "bunu düzelt")
            write_turn(session, "e-user-3.md", "user", "fix the other check")
            write_turn(session, "e-agent.md", "user", "fix the build", attribution="agent")
            write_turn(session, "e-task.md", "user", "fix the build", kind="worker")
            write_turn(
                session, "e-assign.md", "user",
                "Complete assignment thoroughly: fix the build", delegated=True,
            )
            write_turn(session, "e-assistant.md", "assistant", "fix the build", attribution="agent")
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--intents", "--json"))
            rendered = json.dumps(report)
        self.assertEqual(report["excluded"]["delegated"], 3)
        self.assertEqual(report["candidates"][0]["operation"], "fix")
        self.assertEqual(report["candidates"][0]["count"], 3)
        self.assertNotIn("Complete assignment thoroughly", rendered)
        self.assertNotIn("BODYSECRETNOTINLINE1", rendered)

    def test_intents_same_prefix_is_not_one_intent(self):
        stem = "please review the auth module extra words here now "
        auth = stem + "AUTHONE ship the login export"
        bill = stem + "BILLTWO ship the invoice export"
        self.assertEqual(repeats.normalize(auth), repeats.normalize(bill))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            for i in range(3):
                write_turn(session, f"e-a{i}.md", "user", auth)
                write_turn(session, f"e-b{i}.md", "user", bill)
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--intents", "--json"))
            rendered = json.dumps(report)
        self.assertEqual(report["candidates"], [])
        self.assertNotIn(repeats.normalize(auth), rendered)
        self.assertNotIn("AUTHONE", rendered)
        self.assertNotIn("BILLTWO", rendered)

    def test_intents_groups_explicit_bilingual_fix(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            write_turn(session, "e-en.md", "user", "fix the failing check")
            write_turn(session, "e-en2.md", "user", "please fix the check")
            write_turn(session, "e-tr.md", "user", "bunu düzelt")
            write_turn(session, "e-tr2.md", "user", "şunu düzelt")
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--intents", "--json"))
        row = report["candidates"][0]
        self.assertEqual(row["operation"], "fix")
        self.assertEqual(row["count"], 4)
        self.assertEqual(row["ref_count"], 4)
        self.assertTrue(all(ref.startswith("s1/e-") for ref in row["refs"]))
        self.assertNotIn("failing check", json.dumps(report))

    def test_intents_lists_only_open_families_and_reuses_existing_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "_vault" / "sessions" / "s1"
            session.mkdir(parents=True)
            texts = [
                "fix the check",
                "please fix this",
                "bunu düzelt",
                "explain the diff",
                "explain the log",
                "bunu açıkla",
                "orchestrate the release",
                "workflowz the queue",
                "orkestre et",
                "deploy the site",
                "deploy the site now",
                "deploy the site again",
            ]
            for i, text in enumerate(texts):
                write_turn(session, f"e-{i}.md", "user", text)
            before = sorted((ROOT / "skills").rglob("SKILL.md"))
            rendered = self.run_cli(root, "--since", "2026-11-01", "--intents")
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--intents", "--json"))
            after = sorted((ROOT / "skills").rglob("SKILL.md"))
        self.assertEqual(before, after)
        self.assertFalse(report["writes_skills"])
        self.assertEqual(report["operation_families"], ["fix", "explain", "orchestrate"])
        self.assertEqual(
            [row["operation"] for row in report["candidates"]],
            ["explain", "fix", "orchestrate"],
        )
        day = repeats.parse_timestamp(TIMESTAMP).date().isoformat()
        expected_skill = {
            "fix": "diagnosing-bugs",
            "explain": "clarity",
            "orchestrate": "orchestrate",
        }
        for row in report["candidates"]:
            skill = expected_skill[row["operation"]]
            self.assertEqual(row["skill"], skill)
            self.assertIn(f"reuse existing {skill} skill", row["suggestion"])
            self.assertIn("do not create a new skill", row["suggestion"])
            self.assertTrue((Path.home() / ".agents" / "skills" / skill / "SKILL.md").is_file())
            self.assertTrue(row["provenance"])
            for item in row["provenance"]:
                self.assertRegex(item["path"], r"^_vault/sessions/s1/e-\d+\.md$")
                self.assertEqual(item["date"], day)
                self.assertIn(f"provenance: {item['path']} {item['date']}", rendered)
            self.assertNotIn("deploy", row["suggestion"])
        self.assertNotIn("deploy the site", rendered)
        self.assertNotIn("BODYSECRETNOTINLINE1", rendered)

    def test_superseded_decision_is_not_ranked_beside_current(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            projects = root / "projects"
            projects.mkdir()
            (projects / "color-current.md").write_text(
                "---\ndate: 2026-11-18\nstatus: active\n"
                "supersedes: projects/color-old.md\n---\n\n**karar:** green\n",
                encoding="utf-8",
            )
            (projects / "color-old.md").write_text(
                "---\ndate: 2026-11-01\nstatus: superseded\n---\n\n"
                "**karar:** blue\nSECRETOLDDECISION\n",
                encoding="utf-8",
            )
            (projects / "port-current.md").write_text(
                "---\ndate: 2026-11-17\nstatus: decided\ntype: decision-record\n"
                "supersedes: projects/port-old.md\n---\n\n**karar:** 4471\n",
                encoding="utf-8",
            )
            (projects / "port-old.md").write_text(
                "---\ndate: 2026-10-02\nstatus: active\n---\n\n**karar:** 8080\n",
                encoding="utf-8",
            )
            (projects / "still-current.md").write_text(
                "---\ndate: 2026-11-16\nstatus: \"active\"\n---\n\n**karar:** keep\n",
                encoding="utf-8",
            )
            (projects / "iptal-note.md").write_text(
                "# note\n[iptal]\n**karar:** drop\n",
                encoding="utf-8",
            )
            private = root / "private"
            private.mkdir()
            (private / "secret.md").write_text(
                "---\nstatus: active\ndate: 2026-11-18\n---\n**karar:** SECRETPRIVATE\n",
                encoding="utf-8",
            )
            denied = projects / "archive"
            denied.mkdir()
            (denied / "old.md").write_text(
                "---\ndate: 2026-11-18\nstatus: active\n---\n**karar:** ARCHIVEDSECRET\n",
                encoding="utf-8",
            )
            rendered = self.run_cli(root, "--since", "2026-11-01")
            report = json.loads(self.run_cli(root, "--since", "2026-11-01", "--json"))
        ranked = report["decisions"]["ranked"]
        paths = [item["path"] for item in ranked]
        self.assertEqual(paths, [
            "projects/color-current.md",
            "projects/port-current.md",
            "projects/still-current.md",
        ])
        excluded = {item["path"] for item in report["decisions"]["excluded"]}
        self.assertEqual(excluded, {
            "projects/color-old.md",
            "projects/port-old.md",
            "projects/iptal-note.md",
        })
        self.assertEqual(report["decisions"]["superseded_not_ranked"], 3)
        dumped = json.dumps(report)
        self.assertNotIn("SECRETOLDDECISION", dumped)
        self.assertNotIn("SECRETPRIVATE", dumped)
        self.assertNotIn("ARCHIVEDSECRET", dumped)
        self.assertNotIn("projects/color-old.md", rendered)
        self.assertNotIn("projects/port-old.md", rendered)
        self.assertIn("provenance: projects/color-current.md 2026-11-18", rendered)
        self.assertIn("superseded_not_ranked: 3", rendered)
        for item in ranked:
            self.assertNotIn("marker", item)
            self.assertEqual(item["provenance"], f"{item['path']} {item['date']}")
            self.assertRegex(item["date"], r"^\d{4}-\d{2}-\d{2}$")


    def run_cli(self, root: Path, *args: str) -> str:
        buf = StringIO()
        with redirect_stdout(buf):
            code = repeats.main(["--root", str(root), *args])
        self.assertEqual(code, 0)
        return buf.getvalue()


if __name__ == "__main__":
    unittest.main()
