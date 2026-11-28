#!/usr/bin/env python3
"""Classifier fixtures for skills-usage. No live archive and no skill moves."""

from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

_PATH = Path(__file__).resolve().parent / "skills-usage.py"
_SPEC = importlib.util.spec_from_file_location("skills_usage", _PATH)
assert _SPEC and _SPEC.loader
su = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(su)


FOLDED = """---
name: autopilot
description: >-
  Keep a PR merge-ready by triaging comments, resolving clear conflicts, and
  fixing CI in a loop.
---
# Autopilot
"""

DISABLED = """---
name: goal
description: Set a goal that Codex will pursue to completion.
disable-model-invocation: true
---
# Goal
"""

CURATED = """
export const CURATED_SKILLS: CuratedSkill[] = [
	{
		name: "grill",
		also: ["gauntlet-loop"],
	},
	{
		name: "research-before-build",
	},
	{
		name: "delegate-wave",
	},
];
"""


class FrontmatterTests(unittest.TestCase):
    def test_folded_description_joins_with_spaces(self) -> None:
        text, disabled = su.description_of(FOLDED)
        self.assertEqual(
            text,
            "Keep a PR merge-ready by triaging comments, resolving clear conflicts, and fixing CI in a loop.",
        )
        self.assertFalse(disabled)
        self.assertEqual(len(text), 95)

    def test_disable_flag(self) -> None:
        text, disabled = su.description_of(DISABLED)
        self.assertEqual(text, "Set a goal that Codex will pursue to completion.")
        self.assertTrue(disabled)

    def test_curated_names_include_also(self) -> None:
        self.assertEqual(
            su.curated_names(CURATED),
            {"grill", "gauntlet-loop", "research-before-build", "delegate-wave"},
        )


class CountTests(unittest.TestCase):
    def test_three_channels_and_name_boundary(self) -> None:
        events = {
            "reads": [
                {"at": "2026-11-01T00:00:00Z", "args": {"path": "skill://grill"}},
                {"at": "2026-11-02T00:00:00Z", "args": "skills/grill/SKILL.md"},
                {"at": "2026-11-03T00:00:00Z", "args": "skill://grill-me"},
            ],
            "assistant": [
                {"at": "2026-11-04T12:00:00Z", "text": "read skill://grill first", "match": "skill://grill"},
                {"at": "2026-11-04T12:00:00Z", "text": "skill://...", "match": "skill://..."},
            ],
            "prompts": [
                {"at": "2026-11-20T10:00:00Z", "text": "devam /skill:grill", "uses": 2},
                {"at": "2026-11-20T10:00:00Z", "text": "/skill:grill-me", "uses": 9},
            ],
        }
        usage = su.count_usage(["grill", "grill-me"], events)
        self.assertEqual(usage["grill"]["reads"], 2)
        self.assertEqual(usage["grill"]["assistant"], 1)
        self.assertEqual(usage["grill"]["prompts"], 2)
        self.assertEqual(usage["grill"]["uses"], 5)
        self.assertEqual(usage["grill"]["last"].date().isoformat(), "2026-11-20")
        self.assertEqual(usage["grill-me"]["reads"], 1)
        self.assertEqual(usage["grill-me"]["prompts"], 9)
        self.assertEqual(usage["grill-me"]["assistant"], 0)


class VerdictTests(unittest.TestCase):
    def test_keep_curated_even_at_zero(self) -> None:
        self.assertEqual(su.verdict_for(0, True, True), "KEEP")

    def test_keep_at_three_uses(self) -> None:
        self.assertEqual(su.verdict_for(3, False, False), "KEEP")

    def test_merge_overlap_below_keep(self) -> None:
        self.assertEqual(su.verdict_for(0, False, True), "MERGE")
        self.assertEqual(su.verdict_for(2, False, True), "MERGE")

    def test_archive_only_when_unused_and_not_overlap(self) -> None:
        self.assertEqual(su.verdict_for(0, False, False), "ARCHIVE-CANDIDATE")

    def test_low_use_is_not_archived(self) -> None:
        self.assertEqual(su.verdict_for(1, False, False), "LOW")
        self.assertEqual(su.verdict_for(2, False, False), "LOW")


class DryRunTests(unittest.TestCase):
    def test_commands_only_for_archive_candidates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rows = [
                {"name": "shell", "verdict": "ARCHIVE-CANDIDATE", "location": "agents"},
                {"name": "goal", "verdict": "MERGE", "location": "agents"},
                {"name": "grill", "verdict": "KEEP", "location": "agents"},
                {"name": "clarity", "verdict": "ARCHIVE-CANDIDATE", "location": "repo"},
            ]
            commands = su.dry_run_commands(rows, root, "2026-11-29")
        self.assertEqual(len(commands), 1)
        self.assertTrue(commands[0].startswith("mv "))
        self.assertIn("/shell", commands[0])
        self.assertIn("/_archive/2026-11-29/shell", commands[0])
        self.assertNotIn("goal", commands[0])
        self.assertNotIn("clarity", commands[0])

    def test_apply_flag_does_not_move(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "skills"
            skill = root / "shell"
            skill.mkdir(parents=True)
            (skill / "SKILL.md").write_text(DISABLED.replace("goal", "shell"), encoding="utf-8")
            report = Path(tmp) / "out.md"
            code = su.main(
                ["--skills", str(root), "--extra", str(Path(tmp) / "missing"), "--curated", str(Path(tmp) / "no.ts"), "--report", str(report), "--apply"]
            )
            self.assertEqual(code, 0)
            self.assertTrue((skill / "SKILL.md").is_file())
            self.assertIn("ARCHIVE-CANDIDATE", report.read_text(encoding="utf-8"))
            self.assertIn("mv ", report.read_text(encoding="utf-8"))


class ClutterTests(unittest.TestCase):
    def test_savings_ignore_disabled_and_repo_only(self) -> None:
        rows = [
            {"injected": True, "verdict": "ARCHIVE-CANDIDATE", "description_chars": 10, "disabled": False, "location": "agents"},
            {"injected": True, "verdict": "KEEP", "description_chars": 40, "disabled": False, "location": "agents"},
            {"injected": False, "verdict": "ARCHIVE-CANDIDATE", "description_chars": 100, "disabled": True, "location": "agents"},
            {"injected": False, "verdict": "ARCHIVE-CANDIDATE", "description_chars": 7, "disabled": False, "location": "repo"},
        ]
        totals = su.clutter(rows)
        self.assertEqual(totals["injected_chars"], 50)
        self.assertEqual(totals["archive_chars"], 10)
        self.assertEqual(totals["archive_skills"], 1)


if __name__ == "__main__":
    unittest.main()
