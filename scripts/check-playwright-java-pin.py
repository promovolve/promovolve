#!/usr/bin/env python3
"""Fail when the API image Chromium and the Playwright Java driver differ.

The image tag and the sbt pin have to stay on the same major.minor.patch.
Dependabot's playwright-java group can still open with only one of them,
because the MCR tag has no publication date and the group does not wait
for every ecosystem.
"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

DOCKER = re.compile(
    r"^FROM mcr\.microsoft\.com/playwright/java:v(\d+\.\d+\.\d+)-jammy$"
)
SBT = re.compile(
    r'"com\.microsoft\.playwright" % "playwright"\s+% "(\d+\.\d+\.\d+)"'
)


def pin(path, pattern):
    matches = []
    for line in path.read_text().splitlines():
        found = pattern.search(line)
        if found:
            matches.append(found.group(1))
    if len(matches) != 1:
        raise SystemExit(f"{path.name}: expected one Playwright Java pin, found {matches}")
    return matches[0]


def main():
    image = pin(ROOT / "Dockerfile.api", DOCKER)
    library = pin(ROOT / "build.sbt", SBT)
    if image != library:
        raise SystemExit(
            "Playwright Java pin mismatch: "
            f"Dockerfile.api v{image}-jammy, build.sbt {library}"
        )
    print(f"PASS Playwright Java pin {image}")


if __name__ == "__main__":
    main()
