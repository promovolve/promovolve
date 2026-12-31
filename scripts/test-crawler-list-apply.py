#!/usr/bin/env python3
"""Tests for crawler-list-apply.py."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location(
    "crawler_list_apply",
    Path(__file__).with_name("crawler-list-apply.py"),
)
apply = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(apply)


class CrawlerListApplyTest(unittest.TestCase):
    def test_repo_count_matches_the_spec_pin(self) -> None:
        excluded = apply.excluded_patterns(apply.MATCHER_PATH.read_text())
        entries = json.loads(apply.JSON_PATH.read_text())
        count = apply.maintained_count(entries, excluded)
        spec = apply.SPEC_PATH.read_text()
        self.assertRegex(
            spec,
            rf"BotUaMatcher\.MaintainedPatterns\.size shouldBe {count}\b",
        )
        self.assertEqual(excluded, {"AP3A\\.240617\\.008", "Viber", "Code\\/1\\."})

    def test_pin_spec_rejects_a_missing_or_duplicate_pin(self) -> None:
        with self.assertRaises(ValueError):
            apply.pin_spec("no pin here\n", 1532)
        with self.assertRaises(ValueError):
            apply.pin_spec(
                "BotUaMatcher.MaintainedPatterns.size shouldBe 1\n"
                "BotUaMatcher.MaintainedPatterns.size shouldBe 2\n",
                1532,
            )

    def test_apply_writes_json_and_the_spec_pin(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            download = root / "download.json"
            json_path = root / "vendored.json"
            spec_path = root / "BotUaMatcherSpec.scala"
            matcher_path = root / "BotUaMatcher.scala"
            entries = [{"pattern": f"bot-{i}"} for i in range(1001)]
            entries.append({"pattern": "Viber"})
            entries.append({"pattern": "Code\\/1\\."})
            download.write_text(json.dumps(entries))
            json_path.write_text("[]")
            spec_before = (
                "class BotUaMatcherSpec {\n"
                '    "keep the maintained count" in {\n'
                "      examples.size should be > 2000\n"
                "      BotUaMatcher.MaintainedPatterns.size shouldBe 1\n"
                "      examples shouldBe empty\n"
                "    }\n"
                "}\n"
            )
            spec_path.write_text(spec_before)
            matcher_path.write_text(
                '  private[fraud] val Excluded = Set('
                '"AP3A\\\\.240617\\\\.008", "Viber", "Code\\\\/1\\\\.")\n'
            )
            count = apply.apply(download, json_path, spec_path, matcher_path)
            self.assertEqual(count, 1001)
            self.assertEqual(json_path.read_bytes(), download.read_bytes())
            self.assertEqual(
                spec_path.read_text(),
                spec_before.replace(
                    "BotUaMatcher.MaintainedPatterns.size shouldBe 1",
                    "BotUaMatcher.MaintainedPatterns.size shouldBe 1001",
                ),
            )


if __name__ == "__main__":
    unittest.main()
