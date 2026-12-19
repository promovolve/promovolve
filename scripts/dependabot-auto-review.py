"""Check whether a Dependabot patch/minor only modifies supported dependency files."""

import json
import os
from pathlib import Path
import re

PATCH = "version-update:semver-patch"
MINOR = "version-update:semver-minor"
STABLE_VERSION = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
# Dockerfile.api pins the jammy tag only.
JAMMY_TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-jammy")
PLAYWRIGHT_IMAGE = "playwright/java"
PLAYWRIGHT_LIBRARY = "com.microsoft.playwright:playwright"
PLAYWRIGHT_FILES = frozenset({"Dockerfile.api", "build.sbt"})

ALLOWED_FILES = {
    "npm_and_yarn": {
        f"platform/{workspace}/{filename}"
        for workspace in ("banner-bootstrap", "banner-component", "creative-designer", "dashboard-tests", "tailwind")
        for filename in ("package.json", "package-lock.json")
    } | {
        f"dev/r2-local/{filename}"
        for filename in ("package.json", "package-lock.json")
    },
    "go_modules": {"platform/go.mod", "platform/go.sum"},
    "sbt": {"build.sbt", "project/plugins.sbt", "project/build.properties"},
    "pip": {"scripts/rl-test/requirements.txt"},
    # Omit dependabot-auto-review.yml so the approving workflow cannot auto-merge its own edits.
    "github_actions": {
        ".github/workflows/actions.lock",
        ".github/workflows/ci.yml",
        ".github/workflows/crawler-list-refresh.yml",
        ".github/workflows/deploy.yml",
        ".github/workflows/verify-lockfile.yml",
        ".github/workflows/wp-plugin-build.yml",
        ".github/workflows/wp-plugin-release.yml",
    },
}


def version_tuple(pattern, value):
    match = pattern.fullmatch(value or "")
    return tuple(map(int, match.groups())) if match else None


def stable_version(value):
    return version_tuple(STABLE_VERSION, value)


def release_bump(kind, old, new):
    if old[0] != new[0]:
        return False
    if kind == PATCH:
        return old[1] == new[1] and old[2] < new[2]
    if kind == MINOR:
        return old[1] < new[1]
    return False


def is_allowed_update(update):
    # Trust Dependabot's updateType, then confirm the version pair matches that claim.
    old = stable_version(update.get("prevVersion", ""))
    new = stable_version(update.get("newVersion", ""))
    if not old or not new:
        return False
    return release_bump(update.get("updateType"), old, new)


def playwright_java_bump(updates, changed_files):
    # The group id is not an allowlist key, and a one-file group PR must stay manual.
    if len(changed_files) != 2 or len(updates) != 2:
        return False
    if not all(isinstance(update, dict) for update in updates):
        return False
    if not all(
        isinstance(file, dict)
        and file.get("status") == "modified"
        and file.get("filename") in PLAYWRIGHT_FILES
        for file in changed_files
    ):
        return False
    if {file["filename"] for file in changed_files} != PLAYWRIGHT_FILES:
        return False

    parsed = {}
    for update in updates:
        name = update.get("dependencyName")
        if name == PLAYWRIGHT_IMAGE:
            pattern = JAMMY_TAG
        elif name == PLAYWRIGHT_LIBRARY:
            pattern = STABLE_VERSION
        else:
            return False
        if name in parsed:
            return False
        old = version_tuple(pattern, update.get("prevVersion", ""))
        new = version_tuple(pattern, update.get("newVersion", ""))
        if not old or not new or not release_bump(update.get("updateType"), old, new):
            return False
        parsed[name] = (old, new)
    return parsed[PLAYWRIGHT_IMAGE] == parsed[PLAYWRIGHT_LIBRARY]


def is_eligible(updates, changed_files):
    if not isinstance(updates, list) or not updates:
        return False
    if not isinstance(changed_files, list) or not changed_files:
        return False
    if playwright_java_bump(updates, changed_files):
        return True
    if not all(isinstance(update, dict) and is_allowed_update(update) for update in updates):
        return False
    if not all(
        isinstance(file, dict)
        and file.get("status") == "modified"
        and isinstance(file.get("filename"), str)
        for file in changed_files
    ):
        return False

    ecosystems = {update.get("packageEcosystem") for update in updates}
    if len(ecosystems) != 1:
        return False
    allowed_files = ALLOWED_FILES.get(ecosystems.pop(), set())
    filenames = {file["filename"] for file in changed_files}
    return filenames <= allowed_files


def main():
    try:
        updates = json.loads(os.environ["DEPENDABOT_UPDATES"])
        temp = Path(os.environ["RUNNER_TEMP"])
        files = json.loads((temp / "dependabot-files.json").read_text(encoding="utf-8"))
        eligible = is_eligible(updates, files)
    except (KeyError, OSError, TypeError, ValueError):
        print("Could not verify Dependabot metadata or changed files")
        return

    if not eligible:
        print("Update requires manual review")
        return

    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write("eligible=true\n")


if __name__ == "__main__":
    main()
