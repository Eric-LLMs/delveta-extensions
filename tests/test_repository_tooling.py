"""Repository-level tests for project discovery and single-project packaging.

These tests never touch a real extension project. Each test builds a small temporary
repository with two independent projects under ``extensions/`` and drives the same
command-line tools a developer uses. The fixture root lives under the repository's
ignored ``.tmp/`` directory so no system temporary directory is used.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = REPO_ROOT / "scripts"
LIST = SCRIPTS / "list_extensions.py"
VALIDATE = SCRIPTS / "validate_extension.py"
PACKAGE = SCRIPTS / "package_extension.py"


def run(script: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(script), *args],
        cwd=str(REPO_ROOT),
        text=True,
        capture_output=True,
    )


def manifest(slug: str, version: str) -> dict:
    return {
        "manifest_version": 1,
        "runtime_tier": 1,
        "host_api_version": "1.0",
        "id": f"{slug}-runtime",
        "name": f"{slug.title()} Project",
        "version": version,
        "entry": "index.html",
        "permissions": [],
    }


def write_project(
    root: Path,
    slug: str,
    *,
    version: str = "1.0.0",
    build_hook: str | None = None,
    extra: dict[str, str] | None = None,
) -> Path:
    project = root / "extensions" / slug
    (project / "data").mkdir(parents=True, exist_ok=True)
    (project / "manifest.json").write_text(
        json.dumps(manifest(slug, version), indent=2), encoding="utf-8"
    )
    (project / "index.html").write_text(
        f"<!doctype html><title>{slug}</title>", encoding="utf-8"
    )
    (project / "data" / "items.json").write_text('{"items": []}', encoding="utf-8")
    if build_hook is not None:
        (project / "build.py").write_text(build_hook, encoding="utf-8")
    for relative, content in (extra or {}).items():
        target = project / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    return project


class RepositoryToolingTest(unittest.TestCase):
    def setUp(self) -> None:
        base = REPO_ROOT / ".tmp" / "tests"
        base.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(prefix="ext-tooling-", dir=str(base)))
        write_project(self.root, "alpha")
        write_project(self.root, "beta")

    def tearDown(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)

    # ── discovery ─────────────────────────────────────────────────────────

    def test_list_discovers_every_project_without_hard_coding_names(self) -> None:
        result = run(LIST, "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("1. alpha", result.stdout)
        self.assertIn("2. beta", result.stdout)
        self.assertIn("Runtime ID: alpha-runtime", result.stdout)
        self.assertIn("Runtime ID: beta-runtime", result.stdout)
        self.assertIn("Version:    1.0.0", result.stdout)

    def test_list_json_has_independent_entries(self) -> None:
        result = run(LIST, "--root", str(self.root), "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        slugs = [item["slug"] for item in payload["extensions"]]
        self.assertEqual(slugs, ["alpha", "beta"])
        self.assertEqual(payload["extensions"][0]["runtime_id"], "alpha-runtime")

    def test_validate_selects_one_project(self) -> None:
        result = run(VALIDATE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"ok": true', result.stdout)

    def test_validate_unknown_project_lists_options(self) -> None:
        result = run(VALIDATE, "--project", "missing", "--root", str(self.root))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unknown project", result.stderr)
        self.assertIn("alpha, beta", result.stderr)

    # ── single-project packaging ──────────────────────────────────────────

    def test_package_selects_only_the_named_project(self) -> None:
        (self.root / "extensions" / "beta" / "data" / "beta-only.json").write_text(
            '{"owner": "beta"}', encoding="utf-8"
        )
        result = run(PACKAGE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = self.root / "dist" / "alpha" / "alpha-1.0.0.zip"
        self.assertTrue(archive.is_file())
        self.assertFalse((self.root / "dist" / "beta").exists())
        with zipfile.ZipFile(archive) as zipped:
            names = set(zipped.namelist())
            manifest_id = json.loads(zipped.read("manifest.json"))["id"]
        self.assertEqual(manifest_id, "alpha-runtime")
        self.assertIn("index.html", names)
        self.assertIn("manifest.json", names)
        self.assertNotIn("data/beta-only.json", names)
        self.assertNotIn("beta", " ".join(names))

    def test_package_another_project_uses_its_own_output(self) -> None:
        result = run(PACKAGE, "--project", "beta", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "dist" / "beta" / "beta-1.0.0.zip").is_file())
        self.assertFalse((self.root / "dist" / "alpha").exists())

    def test_no_selection_never_packages_everything(self) -> None:
        result = run(PACKAGE, "--root", str(self.root))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no project selected", result.stderr)
        self.assertIn("alpha, beta", result.stderr)
        self.assertFalse((self.root / "dist").exists())

    def test_unknown_project_is_a_clear_error(self) -> None:
        result = run(PACKAGE, "--project", "missing", "--root", str(self.root))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unknown project", result.stderr)
        self.assertIn("alpha, beta", result.stderr)
        self.assertFalse((self.root / "dist").exists())

    def test_two_versions_of_one_project_coexist(self) -> None:
        first = run(PACKAGE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(first.returncode, 0, first.stderr)

        project = self.root / "extensions" / "alpha" / "manifest.json"
        project.write_text(
            json.dumps(manifest("alpha", "1.1.0"), indent=2), encoding="utf-8"
        )
        second = run(PACKAGE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(second.returncode, 0, second.stderr)

        self.assertTrue((self.root / "dist" / "alpha" / "alpha-1.0.0.zip").is_file())
        self.assertTrue((self.root / "dist" / "alpha" / "alpha-1.1.0.zip").is_file())

    def test_explicit_all_builds_each_project_separately(self) -> None:
        result = run(PACKAGE, "--all", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "dist" / "alpha" / "alpha-1.0.0.zip").is_file())
        self.assertTrue((self.root / "dist" / "beta" / "beta-1.0.0.zip").is_file())
        payload = json.loads(result.stdout)
        self.assertEqual(
            sorted(item["project"] for item in payload["projects"]), ["alpha", "beta"]
        )

    # ── project build hooks and packaging boundary ────────────────────────

    def test_build_hook_runs_for_the_selected_project_only(self) -> None:
        hook = (
            "from pathlib import Path\n"
            "Path('data/built.json').write_text('{\"built\": true}', encoding='utf-8')\n"
        )
        alpha = write_project(self.root, "alpha", build_hook=hook)
        beta = write_project(self.root, "beta", build_hook=hook)

        result = run(PACKAGE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)

        self.assertTrue((alpha / "data" / "built.json").is_file())
        self.assertFalse((beta / "data" / "built.json").exists())
        with zipfile.ZipFile(self.root / "dist" / "alpha" / "alpha-1.0.0.zip") as zipped:
            names = set(zipped.namelist())
        self.assertIn("data/built.json", names)
        self.assertNotIn("build.py", names)

    def test_project_metadata_and_docs_never_ship(self) -> None:
        write_project(
            self.root,
            "alpha",
            extra={
                "README.md": "# Alpha",
                "CHANGELOG.md": "# Changes",
                "docs/notes.md": "internal",
            },
        )
        result = run(PACKAGE, "--project", "alpha", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        with zipfile.ZipFile(self.root / "dist" / "alpha" / "alpha-1.0.0.zip") as zipped:
            names = set(zipped.namelist())
        for excluded in ("README.md", "CHANGELOG.md", "docs/notes.md", "build.py"):
            self.assertNotIn(excluded, names)

    def test_missing_build_hook_is_not_an_error(self) -> None:
        result = run(PACKAGE, "--project", "beta", "--root", str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
