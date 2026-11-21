#!/usr/bin/env python3
"""Build a deterministic extension ZIP and report its size.

The archive is validated with ``validate_extension.py`` before writing. If the only
problems are resource limits (file count, total size, compression ratio), ``--force``
still builds the archive so the limit can be demonstrated against the host; structural
and manifest errors are never overridden.

Usage:
    package_extension.py extensions/vocab4k-ai --out dist/vocab4k-ai.zip
    package_extension.py extensions/vocab4k-ai --out dist/vocab4k-ai.zip --force

Media (already-compressed formats) is stored without deflate; text assets are deflated.
Entry order, timestamps and permissions are fixed, so equal inputs produce equal bytes.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import validate_extension as validator  # noqa: E402

STORED_SUFFIXES = frozenset(
    {".mp3", ".wav", ".ogg", ".m4a", ".opus", ".flac", ".webp", ".jpg", ".jpeg",
     ".png", ".gif", ".avif", ".ico", ".woff", ".woff2"}
)
FIXED_DATE = (1980, 1, 1, 0, 0, 0)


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


def build_zip(extension_dir: Path, out_path: Path, files: list[str]) -> dict:
    root = extension_dir.resolve()
    tmp_dir = Path(__file__).resolve().parent.parent / ".tmp" / "package-build"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    staged = tmp_dir / (out_path.name + ".part")
    if staged.exists():
        staged.unlink()

    digest = hashlib.sha256()
    total = 0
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
    return {
        "zip_bytes": out_path.stat().st_size,
        "entries": len(files),
        "total_bytes": total,
        "sha256": digest.hexdigest(),
    }


def _print_issues(report: validator.Report) -> None:
    for issue in report.errors:
        location = f" [{issue.path}]" if issue.path else ""
        print(f"ERROR {issue.code}: {issue.message}{location}", file=sys.stderr)
    for issue in report.warnings:
        location = f" [{issue.path}]" if issue.path else ""
        print(f"WARN  {issue.code}: {issue.message}{location}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extension_dir", help="extension root containing manifest.json")
    parser.add_argument("--out", required=True, help="output ZIP path")
    parser.add_argument("--force", action="store_true",
                        help="build despite resource-limit violations (never structural)")
    parser.add_argument("--report", help="write the packaging report as JSON")
    args = parser.parse_args(argv)

    extension_dir = Path(args.extension_dir)
    out_path = Path(args.out)
    report = validator.validate_directory(extension_dir)
    _print_issues(report)
    if report.errors:
        blocking = [issue for issue in report.errors
                    if not args.force or issue.code not in validator.FORCEABLE_CODES]
        if blocking:
            print(f"Refusing to package: {len(blocking)} blocking error(s).", file=sys.stderr)
            return 2
        print(f"WARNING: building despite {len(report.errors)} resource-limit error(s); "
              "the host will refuse this archive.", file=sys.stderr)

    files = validator.runtime_files(extension_dir)
    result = build_zip(extension_dir, out_path, files)

    archive_report = validator.validate_zip(out_path)
    _print_issues(archive_report)
    blocking = [issue for issue in archive_report.errors
                if not args.force or issue.code not in validator.FORCEABLE_CODES]
    if blocking:
        print(f"Produced archive is invalid: {len(blocking)} blocking error(s). "
              "Removing it.", file=sys.stderr)
        out_path.unlink(missing_ok=True)
        return 3

    payload = {
        "extension_dir": str(extension_dir.resolve()),
        "out": str(out_path.resolve()),
        **result,
        "warnings": [issue.as_dict() for issue in archive_report.warnings],
        "limit_errors": [issue.as_dict() for issue in archive_report.errors],
    }
    if args.report:
        Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        Path(args.report).write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
