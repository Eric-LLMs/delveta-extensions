#!/usr/bin/env python3
"""List the independent extension projects in this repository.

    python scripts/list_extensions.py
    python scripts/list_extensions.py --json

The list is generated from the directories under ``extensions/``. No project name is
hard-coded here: adding or removing a project changes only the filesystem.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import extension_projects as projects  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", help="repository root (default: this repository)")
    parser.add_argument("--json", action="store_true", help="print machine-readable JSON")
    args = parser.parse_args(argv)

    root = projects.repository_root(args.root)
    found = projects.discover(root)
    if args.json:
        payload = {
            "root": str(root),
            "extensions": [
                {
                    "slug": project.slug,
                    "name": project.name,
                    "runtime_id": project.runtime_id,
                    "version": project.version,
                    "status": project.status if project.error is None else "invalid",
                    "path": project.path.relative_to(root).as_posix(),
                    "readme": (
                        project.readme.relative_to(root).as_posix()
                        if project.readme is not None else None
                    ),
                    "error": project.error,
                }
                for project in found
            ],
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if not found:
        print(f"No extension projects found under {projects.projects_root(root)}")
        return 0

    print("Available Extensions")
    for index, project in enumerate(found, start=1):
        print()
        print(f"{index}. {project.slug}")
        if project.error is not None:
            print(f"   Status: invalid ({project.error})")
            print(f"   Path:   {project.path.relative_to(root).as_posix()}")
            continue
        print(f"   Name:       {project.name}")
        print(f"   Runtime ID: {project.runtime_id}")
        print(f"   Version:    {project.version}")
        print(f"   Status:     {project.status}")
        print(f"   Path:       {project.path.relative_to(root).as_posix()}")
        if project.readme is not None:
            print(f"   README:     {project.readme.relative_to(root).as_posix()}")
    print()
    print("Choose one project for validation or packaging, for example:")
    print(f"  python scripts/package_extension.py --project {found[0].slug}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
