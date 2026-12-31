#!/usr/bin/env python3
"""Vendor downloaded crawler-user-agents.json and pin BotUaMatcherSpec."""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JSON_PATH = ROOT / "modules/core/src/main/resources/fraud/crawler-user-agents.json"
SPEC_PATH = ROOT / "modules/core/src/test/scala/promovolve/fraud/BotUaMatcherSpec.scala"
MATCHER_PATH = ROOT / "modules/core/src/main/scala/promovolve/fraud/BotUaMatcher.scala"

EXCLUDED_SET = re.compile(r"private\[fraud\]\s+val Excluded\s*=\s*Set\((.*?)\)", re.S)
SCALA_STRING = re.compile(r'"((?:\\.|[^"\\])*)"')
COUNT_PIN = re.compile(r"(BotUaMatcher\.MaintainedPatterns\.size shouldBe )\d+")


def excluded_patterns(matcher_source: str) -> set[str]:
    match = EXCLUDED_SET.search(matcher_source)
    if match is None:
        raise ValueError("BotUaMatcher.Excluded set not found")
    values = {re.sub(r"\\(.)", r"\1", s) for s in SCALA_STRING.findall(match.group(1))}
    if not values:
        raise ValueError("BotUaMatcher.Excluded set is empty")
    return values


def maintained_count(entries: object, excluded: set[str]) -> int:
    if not isinstance(entries, list) or len(entries) <= 1000:
        raise ValueError("download is not the crawler-user-agents list")
    count = 0
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("pattern"), str):
            raise ValueError("download is not the crawler-user-agents list")
        if entry["pattern"] not in excluded:
            count += 1
    return count


def pin_spec(spec_source: str, count: int) -> str:
    if len(COUNT_PIN.findall(spec_source)) != 1:
        raise ValueError("BotUaMatcherSpec needs one maintained-pattern count pin")
    return COUNT_PIN.sub(rf"\g<1>{count}", spec_source, count=1)


def apply(download: Path, json_path: Path, spec_path: Path, matcher_path: Path) -> int:
    entries = json.loads(download.read_text())
    excluded = excluded_patterns(matcher_path.read_text())
    count = maintained_count(entries, excluded)
    json_path.write_bytes(download.read_bytes())
    spec_path.write_text(pin_spec(spec_path.read_text(), count))
    return count


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: crawler-list-apply.py <downloaded.json>", file=sys.stderr)
        return 2
    try:
        count = apply(Path(argv[1]), JSON_PATH, SPEC_PATH, MATCHER_PATH)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(exc, file=sys.stderr)
        return 1
    print(f"maintained crawler patterns: {count}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
