#!/usr/bin/env python3
"""Tests for the POP backend. Run: python3 -m unittest backend/test_pop.py"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pop  # noqa: E402

SAMPLE = {
    "project_name": "Test Venture",
    "owner": "Patrick Diamitani",
    "outcome": "10 paying customers use it weekly",
    "working_model": "User signs up, runs the core flow, pays monthly.",
    "tools": [{"name": "Stripe", "purpose": "checkout"}],
    "knowledge_gaps": ["pricing willingness"],
    "kpis": [{"name": "Paying customers", "baseline": "0", "target": "10",
              "source": "Stripe", "cadence": "weekly"}],
    "tasks": [
        {"title": "Optimize onboarding", "phase": "D2", "npao": "O", "done_when": "conversion up"},
        {"title": "Build core flow", "phase": "D2", "npao": "N", "done_when": "a stranger completes it"},
        {"title": "Research pricing", "phase": "PreD", "npao": "N", "done_when": "brief filed"},
    ],
    "pnl_owner": "Patrick Diamitani",
    "options": {"prd": True, "overview": True, "asana_csv": True},
}


class PopBackendTest(unittest.TestCase):
    def test_skill_package_validates(self):
        self.assertEqual(pop.validate(), [])

    def test_generate_full_package_no_placeholders(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "pkg"
            written = pop.generate(dict(SAMPLE), out, today="2026-12-28")
            for name in ["00-intent-brief.md", "01-jtbd.md", "02-kpi-tracking.md",
                         "03-architecture.mmd", "04-project-master-doc.md",
                         "05-build-guide.md", "06-execution-handoff.md", "07-prd.md",
                         "08-project-overview.md", "asana-tasks.csv", "CONTEXT.md",
                         "state.json", "manifest.json"]:
                self.assertIn(name, written)
                self.assertTrue((out / name).stat().st_size > 0)
            master = (out / "04-project-master-doc.md").read_text()
            for section in range(1, 15):
                self.assertIn(f"## {section}.", master)
            for name in written:
                if name.endswith(".md"):
                    text = (out / name).read_text()
                    self.assertNotIn("[PROJECT_NAME]", text, name)
                    self.assertNotIn("{{COMPANY_NAME}}", text, name)

    def test_npao_ordering_and_first_necessity(self):
        guide_tasks = pop.sort_tasks(SAMPLE["tasks"])
        self.assertEqual([t["title"] for t in guide_tasks],
                         ["Research pricing", "Build core flow", "Optimize onboarding"])

    def test_context_flash_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "pkg"
            pop.generate(dict(SAMPLE), out, today="2026-12-28")
            flashed = pop.flash(out)
            self.assertIn("Test Venture", flashed)
            self.assertIn("Research pricing", flashed)
            state = json.loads((out / "state.json").read_text())
            self.assertEqual(state["pnl_owner"], "Patrick Diamitani")

    def test_missing_pnl_owner_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            intake = Path(tmp) / "intake.json"
            bad = dict(SAMPLE, pnl_owner="")
            intake.write_text(json.dumps(bad))
            with self.assertRaises(ValueError):
                pop.load_intake(intake)

    def test_secret_in_intake_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            intake = Path(tmp) / "intake.json"
            bad = dict(SAMPLE, outcome="use key sk-" + "a" * 24)
            intake.write_text(json.dumps(bad))
            with self.assertRaises(ValueError):
                pop.load_intake(intake)

    def test_refuses_overwrite_and_skill_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "pkg"
            pop.generate(dict(SAMPLE), out)
            with self.assertRaises(ValueError):
                pop.generate(dict(SAMPLE), out)
            pop.generate(dict(SAMPLE), out, force=True)
        with self.assertRaises(ValueError):
            pop.generate(dict(SAMPLE), pop.SKILL_DIR / "out", force=True)


if __name__ == "__main__":
    unittest.main()
