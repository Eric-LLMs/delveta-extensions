#!/usr/bin/env python3
"""Discover the independent extension projects in this repository.

One repository holds several independent projects. A project is a directory under
``extensions/`` that carries its own ``manifest.json``; the directory name is the
repository-level Project Slug, which is not the same thing as the runtime identity the
host reads from ``manifest.json#id``.

Nothing here knows any project by name. Discovery and selection are driven entirely by
the directories that exist on disk, so adding a project never changes this module or the
commands built on it.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

#: Repository root when a caller does not override it (``scripts/`` -> repository root).
DEFAULT_ROOT = Path(__file__).resolve().parent.parent

PROJECTS_DIR = "extensions"
MANIFEST = "manifest.json"

#: A slug is one path component: no separators, no drive letters, no traversal.
SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
VERSION_RE = re.compile(r"^(\d+)\.\d+\.\d+")


class ProjectSelectionError(Exception):
    """A project cannot be selected; the message is meant for the user."""


@dataclass(frozen=True)
class Project:
    """One directory under ``extensions/`` and the manifest it currently carries."""

    slug: str
    path: Path
    manifest: dict | None
    error: str | None = None

    @property
    def runtime_id(self) -> str | None:
        value = (self.manifest or {}).get("id")
        return value if isinstance(value, str) and value else None

    @property
    def name(self) -> str | None:
        value = (self.manifest or {}).get("name")
        return value if isinstance(value, str) and value else None

    @property
    def version(self) -> str | None:
        value = (self.manifest or {}).get("version")
        return value if isinstance(value, str) and value else None

    @property
    def status(self) -> str:
        """Repository display status derived from the manifest version.

        Major version 0 is experimental, 1 and above is stable. This is a display
        convention only; the host does not read a status field.
        """
        match = VERSION_RE.match(self.version or "")
        if match is None:
            return "unknown"
        return "experimental" if int(match.group(1)) == 0 else "stable"

    @property
    def readme(self) -> Path | None:
        candidate = self.path / "README.md"
        return candidate if candidate.is_file() else None


def repository_root(root: str | Path | None = None) -> Path:
    return Path(root).resolve() if root is not None else DEFAULT_ROOT


def projects_root(root: str | Path | None = None) -> Path:
    return repository_root(root) / PROJECTS_DIR


def _load_project(directory: Path) -> Project:
    manifest_path = directory / MANIFEST
    if not manifest_path.is_file():
        return Project(directory.name, directory, None, f"missing {MANIFEST}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return Project(directory.name, directory, None, f"unreadable {MANIFEST}: {exc}")
    if not isinstance(manifest, dict):
        return Project(directory.name, directory, None, f"{MANIFEST} must be a JSON object")
    return Project(directory.name, directory, manifest)


def discover(root: str | Path | None = None) -> list[Project]:
    """Every project directory under ``extensions/``, sorted by slug.

    Hidden and underscore-prefixed directories are repository scratch, not projects.
    A directory without a usable manifest is still returned (with ``error`` set) so the
    list command can report it instead of silently hiding a broken project.
    """
    base = projects_root(root)
    if not base.is_dir():
        return []
    projects: list[Project] = []
    for entry in sorted(base.iterdir(), key=lambda item: item.name.lower()):
        if not entry.is_dir() or entry.name.startswith((".", "_")):
            continue
        projects.append(_load_project(entry))
    return projects


def valid_projects(root: str | Path | None = None) -> list[Project]:
    return [project for project in discover(root) if project.error is None]


def available_slugs(root: str | Path | None = None) -> list[str]:
    return [project.slug for project in valid_projects(root)]


def _selection_help(root: str | Path | None = None) -> str:
    slugs = available_slugs(root)
    if slugs:
        return "Available projects: " + ", ".join(slugs)
    return f"No extension projects found under {projects_root(root)}"


def resolve(slug: str, root: str | Path | None = None) -> Project:
    """Resolve one project slug, or raise ``ProjectSelectionError`` with the options."""
    if not isinstance(slug, str) or not SLUG_RE.match(slug) or slug in (".", ".."):
        raise ProjectSelectionError(
            f"Invalid project name: {slug!r}. {_selection_help(root)}"
        )
    for project in discover(root):
        if project.slug == slug:
            if project.error is not None:
                raise ProjectSelectionError(
                    f"Project {slug!r} is not usable: {project.error}"
                )
            return project
    raise ProjectSelectionError(
        f"Unknown project: {slug!r}. {_selection_help(root)}"
    )


def project_at(directory: str | Path) -> Project:
    """Describe one directory as a project without consulting the repository index.

    Used by the legacy path form of the commands so a directory outside ``extensions/``
    can still be validated or packaged explicitly.
    """
    path = Path(directory).resolve()
    return _load_project(path)


def require_one(
    project: str | None,
    *,
    all_projects: bool,
    root: str | Path | None = None,
) -> list[Project]:
    """Turn the two selection flags into the exact set a command should operate on.

    There is deliberately no default: a command without a selection refuses to run
    instead of silently operating on every project.
    """
    if all_projects and project:
        raise ProjectSelectionError("choose either --project or --all, not both")
    if all_projects:
        projects = valid_projects(root)
        if not projects:
            raise ProjectSelectionError(_selection_help(root))
        return projects
    if project:
        return [resolve(project, root)]
    raise ProjectSelectionError(
        "No project selected. Pass --project <slug> for one project, "
        "or --all to build every project explicitly. " + _selection_help(root)
    )


def print_selection_error(error: ProjectSelectionError) -> None:
    import sys

    print(str(error), file=sys.stderr)
