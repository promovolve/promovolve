"""Check whether a Dependabot patch/minor only modifies supported dependency files."""

import json
import os
from pathlib import Path
import re

PATCH = "version-update:semver-patch"
MINOR = "version-update:semver-minor"
STABLE_VERSION = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")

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


def stable_version(value):
    match = STABLE_VERSION.fullmatch(value)
    return tuple(map(int, match.groups())) if match else None


def is_allowed_update(update):
    # Trust Dependabot's updateType, then confirm the version pair matches that claim.
    kind = update.get("updateType")
    old = stable_version(update.get("prevVersion", ""))
    new = stable_version(update.get("newVersion", ""))
    if not old or not new or old[0] != new[0]:
        return False
    if kind == PATCH:
        return old[1] == new[1] and old[2] < new[2]
    if kind == MINOR:
        return old[1] < new[1]
    return False


def is_eligible(updates, changed_files):
    if not isinstance(updates, list) or not updates:
        return False
    if not isinstance(changed_files, list) or not changed_files:
        return False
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
