#!/usr/bin/env python3
"""Build one deterministic extension ZIP and report its size.

Selection is explicit and single-project by default:

    python scripts/package_extension.py --project vocab4k-ai

Only the named project is built. Its optional ``build.py`` hook runs first (with the
project directory as the working directory), then the runtime files are validated and
zipped to ``dist/<slug>/<slug>-<version>.zip``. Other projects are never touched.

    python scripts/package_extension.py --all          # explicit batch build
    python scripts/package_extension.py <dir> --out <zip>   # legacy explicit path

The archive is validated with ``validate_extension.py`` before writing. If the only
problems are resource limits (file count, total size, compression ratio), ``--force``
still builds the archive so the limit can be demonstrated against the host; structural
and manifest errors are never overridden.

Media (already-compressed formats) is stored without deflate; text assets are deflated.
Entry order, timestamps and permissions are fixed, so equal inputs produce equal bytes.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import extension_projects  # noqa: E402
import validate_extension as validator  # noqa: E402

STORED_SUFFIXES = frozenset(
    {".mp3", ".wav", ".ogg", ".m4a", ".opus", ".flac", ".webp", ".jpg", ".jpeg",
     ".png", ".gif", ".avif", ".ico", ".woff", ".woff2"}
)
FIXED_DATE = (1980, 1, 1, 0, 0, 0)
BUILD_HOOK = "build.py"


def _zip_info(relative: str, size: int) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(relative, date_time=FIXED_DATE)
    info.compress_type = (
        zipfile.ZIP_STORED
        if Path(relative).suffix.lower() in STORED_SUFFIXES
        else zipfile.ZIP_DEFLATED
    )
    info.external_attr = 0o100644 << 16
    info.create_system = 3  # Unix, so the mode bits above are meaningful
    info.file_size = size
    return info


def build_zip(extension_dir: Path, out_path: Path, files: list[str], staging_root: Path) -> dict:
    root = extension_dir.resolve()
    staging_root.mkdir(parents=True, exist_ok=True)
    staged = staging_root / f"{out_path.name}.{os.getpid()}.part"
    staged.unlink(missing_ok=True)

    digest = hashlib.sha256()
    total = 0
    try:
        with zipfile.ZipFile(staged, "w", allowZip64=True) as archive:
            for relative in sorted(files):
                source = root / relative
                data = source.read_bytes()
                info = _zip_info(relative, len(data))
                archive.writestr(info, data)
                total += len(data)
                digest.update(data)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        os.replace(staged, out_path)
    finally:
        staged.unlink(missing_ok=True)

    zip_digest = hashlib.sha256()
    with out_path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            zip_digest.update(chunk)
    return {
        "zip_bytes": out_path.stat().st_size,
        "entries": len(files),
        "total_bytes": total,
        "content_sha256": digest.hexdigest(),
        "zip_sha256": zip_digest.hexdigest(),
    }


def _print_issues(report: validator.Report) -> None:
    for issue in report.errors:
        location = f" [{issue.path}]" if issue.path else ""
        print(f"ERROR {issue.code}: {issue.message}{location}", file=sys.stderr)
    for issue in report.warnings:
        location = f" [{issue.path}]" if issue.path else ""
        print(f"WARN  {issue.code}: {issue.message}{location}", file=sys.stderr)


def run_build_hook(project: extension_projects.Project) -> int:
    """Run the project's own build step, if it declares one.

    The hook is a plain ``build.py`` at the project root. It runs with the project
    directory as its working directory and must finish successfully before packaging;
    how it builds (plain files, a bundler, a compiler) is the project's own concern.
    """
    hook = project.path / BUILD_HOOK
    if not hook.is_file():
        return 0
    print(f"Running project build hook: {hook}", file=sys.stderr)
    completed = subprocess.run([sys.executable, str(hook)], cwd=project.path)
    if completed.returncode != 0:
        print(
            f"Project build hook failed with exit code {completed.returncode}; "
            "nothing was packaged.",
            file=sys.stderr,
        )
        return completed.returncode or 1
    return 0


def default_out(root: Path, project: extension_projects.Project) -> Path:
    version = project.version
    if not version:
        raise ValueError(f"project {project.slug!r} has no version in manifest.json")
    return root / "dist" / project.slug / f"{project.slug}-{version}.zip"


def package_one(
    project: extension_projects.Project,
    *,
    root: Path,
    out_path: Path,
    force: bool,
    report_path: Path | None,
    emit: bool = True,
) -> int:
    hook_status = run_build_hook(project)
    if hook_status:
        return 1

    report = validator.validate_directory(project.path)
    _print_issues(report)
    if report.errors:
        blocking = [issue for issue in report.errors
                    if not force or issue.code not in validator.FORCEABLE_CODES]
        if blocking:
            print(f"Refusing to package {project.slug}: {len(blocking)} blocking error(s).",
                  file=sys.stderr)
            return 2
        print(f"WARNING: building {project.slug} despite {len(report.errors)} "
              "resource-limit error(s); the host will refuse this archive.", file=sys.stderr)

    files = validator.runtime_files(project.path)
    result = build_zip(project.path, out_path, files, root / ".tmp" / "package-build")

    archive_report = validator.validate_zip(out_path)
    _print_issues(archive_report)
    blocking = [issue for issue in archive_report.errors
                if not force or issue.code not in validator.FORCEABLE_CODES]
    if blocking:
        print(f"Produced archive for {project.slug} is invalid: {len(blocking)} "
              "blocking error(s). Removing it.", file=sys.stderr)
        out_path.unlink(missing_ok=True)
        return 3

    payload = {
        "project": project.slug,
        "runtime_id": project.runtime_id,
        "version": project.version,
        "extension_dir": str(project.path.resolve()),
        "out": str(out_path.resolve()),
        **result,
        "warnings": [issue.as_dict() for issue in archive_report.warnings],
        "limit_errors": [issue.as_dict() for issue in archive_report.errors],
    }
    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    if emit:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _project_from_path(path: Path) -> extension_projects.Project:
    project = extension_projects.project_at(path)
    if project.error is not None:
        raise extension_projects.ProjectSelectionError(
            f"{path} is not a usable extension project: {project.error}"
        )
    return project


def _infer_root(project: extension_projects.Project) -> Path:
    if project.path.parent.name == extension_projects.PROJECTS_DIR:
        return project.path.parent.parent
    return extension_projects.DEFAULT_ROOT


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extension_dir", nargs="?", help="explicit project directory")
    parser.add_argument("--project", help="project slug under extensions/")
    parser.add_argument("--all", action="store_true",
                        help="package every discovered project (explicit batch only)")
    parser.add_argument("--root", help="repository root (default: this repository)")
    parser.add_argument("--out", help="output ZIP (single project only)")
    parser.add_argument("--force", action="store_true",
                        help="build despite resource-limit violations (never structural)")
    parser.add_argument("--report", help="write the packaging report as JSON (single project)")
    args = parser.parse_args(argv)

    selected = sum(value is not None for value in (args.extension_dir, args.project)) + int(args.all)
    if selected > 1:
        parser.error("choose exactly one of: a directory, --project <slug>, --all")
    if selected == 0:
        root = extension_projects.repository_root(args.root)
        slugs = extension_projects.available_slugs(root)
        parser.error(
            "no project selected. Pass --project <slug> for one project, or --all to "
            "build every project explicitly. "
            + ("Available projects: " + ", ".join(slugs) if slugs
               else f"No projects found under {extension_projects.projects_root(root)}")
        )
    if args.all and (args.out or args.report):
        parser.error("--out and --report apply to a single project; not with --all")

    root = extension_projects.repository_root(args.root)

    if args.all:
        projects = extension_projects.valid_projects(root)
        if not projects:
            print(f"No usable extension projects found under "
                  f"{extension_projects.projects_root(root)}", file=sys.stderr)
            return 2
        results = []
        failures = 0
        for project in projects:
            try:
                out_path = default_out(root, project)
            except ValueError as exc:
                failures += 1
                results.append({"project": project.slug, "ok": False, "error": str(exc)})
                print(f"SKIP {project.slug}: {exc}", file=sys.stderr)
                continue
            status = package_one(
                project,
                root=root,
                out_path=out_path,
                force=args.force,
                report_path=None,
                emit=False,
            )
            failures += 0 if status == 0 else 1
            results.append({"project": project.slug, "ok": status == 0, "exit": status,
                            "out": str(out_path)})
        print(json.dumps({"root": str(root), "projects": results}, ensure_ascii=False, indent=2))
        return 0 if failures == 0 else 1

    if args.project:
        try:
            project = extension_projects.resolve(args.project, root)
        except extension_projects.ProjectSelectionError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    else:
        try:
            project = _project_from_path(Path(args.extension_dir))
        except extension_projects.ProjectSelectionError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        if args.root is None:
            root = _infer_root(project)

    if args.out:
        out_path = Path(args.out)
    else:
        try:
            out_path = default_out(root, project)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    report_path = Path(args.report) if args.report else None
    return package_one(
        project, root=root, out_path=out_path, force=args.force, report_path=report_path
    )


if __name__ == "__main__":
    raise SystemExit(main())
