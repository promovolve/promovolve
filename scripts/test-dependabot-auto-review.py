"""What the Dependabot auto-review policy accepts or rejects."""

import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "dependabot_auto_review",
    Path(__file__).with_name("dependabot-auto-review.py"),
)
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)


def update(**fields):
    base = {
        "dependencyName": "example",
        "dependencyType": "direct:development",
        "directory": "/platform/banner-component",
        "packageEcosystem": "npm_and_yarn",
        "targetBranch": "main",
        "compatScore": 0,
        "maintainerChanges": False,
        "dependencyGroup": "",
        "alertState": "",
        "ghsaId": "",
        "cvss": 0,
    }
    base.update(fields)
    return base


class DependabotAutoReviewTest(unittest.TestCase):
    def test_allows_semver_patch_in_allowlisted_npm_files(self):
        self.assertTrue(
            policy.is_eligible(
                [update(updateType=policy.PATCH, prevVersion="4.1.11", newVersion="4.1.12")],
                [
                    {"filename": "platform/banner-component/package.json", "status": "modified"},
                    {"filename": "platform/banner-component/package-lock.json", "status": "modified"},
                ],
            )
        )

    def test_allows_semver_minor_in_allowlisted_npm_files(self):
        self.assertTrue(
            policy.is_eligible(
                [update(updateType=policy.MINOR, prevVersion="4.1.11", newVersion="4.2.0")],
                [
                    {"filename": "platform/banner-component/package.json", "status": "modified"},
                    {"filename": "platform/banner-component/package-lock.json", "status": "modified"},
                ],
            )
        )

    def test_rejects_major_even_in_allowlisted_files(self):
        self.assertFalse(
            policy.is_eligible(
                [
                    update(
                        updateType="version-update:semver-major",
                        prevVersion="4.1.11",
                        newVersion="5.0.0",
                    )
                ],
                [
                    {"filename": "platform/banner-component/package.json", "status": "modified"},
                    {"filename": "platform/banner-component/package-lock.json", "status": "modified"},
                ],
            )
        )

    def test_rejects_minor_when_update_type_and_versions_disagree(self):
        self.assertFalse(
            policy.is_allowed_update(
                update(updateType=policy.MINOR, prevVersion="4.1.11", newVersion="4.1.12")
            )
        )

    def test_allows_tailwind_lockfile_patch(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        dependencyName="postcss",
                        packageEcosystem="npm_and_yarn",
                        directory="/platform/tailwind",
                        dependencyType="indirect",
                        updateType=policy.PATCH,
                        prevVersion="8.5.33",
                        newVersion="8.5.34",
                    )
                ],
                [{"filename": "platform/tailwind/package-lock.json", "status": "modified"}],
            )
        )

    def test_allows_sbt_version_patch_in_build_properties(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        dependencyName="org.scala-sbt:sbt",
                        packageEcosystem="sbt",
                        directory="/",
                        dependencyType="direct:production",
                        updateType=policy.PATCH,
                        prevVersion="1.13.0",
                        newVersion="1.13.1",
                    )
                ],
                [{"filename": "project/build.properties", "status": "modified"}],
            )
        )

    def test_allows_r2_local_patch_and_minor(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        dependencyName="sharp",
                        packageEcosystem="npm_and_yarn",
                        directory="/dev/r2-local",
                        updateType=policy.PATCH,
                        prevVersion="0.35.4",
                        newVersion="0.35.5",
                    ),
                    update(
                        dependencyName="wrangler",
                        packageEcosystem="npm_and_yarn",
                        directory="/dev/r2-local",
                        dependencyType="direct:development",
                        updateType=policy.MINOR,
                        prevVersion="4.146.0",
                        newVersion="4.149.0",
                    ),
                ],
                [
                    {"filename": "dev/r2-local/package.json", "status": "modified"},
                    {"filename": "dev/r2-local/package-lock.json", "status": "modified"},
                ],
            )
        )

    def test_allows_pip_requirements_patch(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        packageEcosystem="pip",
                        directory="/scripts/rl-test",
                        updateType=policy.PATCH,
                        prevVersion="6.0.3",
                        newVersion="6.0.4",
                    )
                ],
                [{"filename": "scripts/rl-test/requirements.txt", "status": "modified"}],
            )
        )

    def test_allows_github_actions_patch_for_ci_and_lock(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        packageEcosystem="github_actions",
                        directory="/",
                        updateType=policy.PATCH,
                        prevVersion="1.5.14",
                        newVersion="1.5.16",
                    )
                ],
                [
                    {"filename": ".github/workflows/ci.yml", "status": "modified"},
                    {"filename": ".github/workflows/actions.lock", "status": "modified"},
                ],
            )
        )

    def test_rejects_github_actions_when_auto_review_workflow_changes(self):
        # Keep a SemVer-valid patch so failure comes from the file allowlist, not version gates.
        self.assertFalse(
            policy.is_eligible(
                [
                    update(
                        packageEcosystem="github_actions",
                        directory="/",
                        updateType=policy.PATCH,
                        prevVersion="3.3.0",
                        newVersion="3.3.1",
                    )
                ],
                [
                    {"filename": ".github/workflows/dependabot-auto-review.yml", "status": "modified"},
                    {"filename": ".github/workflows/deploy.yml", "status": "modified"},
                    {"filename": ".github/workflows/actions.lock", "status": "modified"},
                ],
            )
        )

    def test_allows_github_actions_patch_for_deploy_and_lock(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        packageEcosystem="github_actions",
                        directory="/",
                        updateType=policy.PATCH,
                        prevVersion="3.3.0",
                        newVersion="3.3.1",
                    )
                ],
                [
                    {"filename": ".github/workflows/deploy.yml", "status": "modified"},
                    {"filename": ".github/workflows/actions.lock", "status": "modified"},
                ],
            )
        )

    def test_rejects_unsupported_ecosystem_files(self):
        self.assertFalse(
            policy.is_eligible(
                [
                    update(
                        packageEcosystem="terraform",
                        updateType=policy.PATCH,
                        prevVersion="1.0.0",
                        newVersion="1.0.1",
                    )
                ],
                [{"filename": "terraform/main.tf", "status": "modified"}],
            )
        )


    def test_allows_mixed_patch_and_minor_same_ecosystem(self):
        self.assertTrue(
            policy.is_eligible(
                [
                    update(
                        dependencyName="vitest",
                        updateType=policy.MINOR,
                        prevVersion="4.1.11",
                        newVersion="4.2.0",
                    ),
                    update(
                        dependencyName="@vitest/mocker",
                        updateType=policy.PATCH,
                        prevVersion="4.1.11",
                        newVersion="4.1.12",
                    ),
                ],
                [
                    {"filename": "platform/banner-component/package.json", "status": "modified"},
                    {"filename": "platform/banner-component/package-lock.json", "status": "modified"},
                ],
            )
        )

    def test_allows_minor_when_component_crosses_two_digits(self):
        self.assertTrue(
            policy.is_allowed_update(
                update(updateType=policy.MINOR, prevVersion="1.9.0", newVersion="1.10.0")
            )
        )

    def test_rejects_version_downgrade_labeled_minor(self):
        self.assertFalse(
            policy.is_allowed_update(
                update(updateType=policy.MINOR, prevVersion="1.5.0", newVersion="1.4.0")
            )
        )


if __name__ == "__main__":
    unittest.main()
