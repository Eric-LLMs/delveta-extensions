#!/usr/bin/env python3
"""Package a directory as a host-acceptable Data Pack zip.

The input directory must already contain the dataset files under the layout described by
``datapack.json``. If ``datapack.json`` is absent, the manifest is generated from the
command-line identity flags and the measured directory contents; it is embedded in the
zip but not written back to the source directory.

Every archive is validated before it is promoted, and the finished zip is validated a
second time by re-reading it. Output is deterministic: sorted entries and fixed
timestamps, so identical inputs produce identical bytes with the same zlib build.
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

import validate_datapack as vd  # noqa: E402

FIXED_DATE = (1980, 1, 1, 0, 0, 0)


def _load_records(path: Path, fmt: str) -> list:
    report = vd.Report()
    rows = vd._load_records(path, fmt, report)
    if rows is None:
        raise SystemExit("; ".join(issue.message for issue in report.errors))
    return rows


def _files_in(root: Path, exclude: set[str]) -> list[str]:
    return sorted(
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file() and path.relative_to(root).as_posix() not in exclude
    )


def _digest(path: Path) -> str:
    sha = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def build_manifest(root: Path, args: argparse.Namespace) -> dict:
    missing = [
        flag
        for flag, value in (
            ("--dataset", args.dataset),
            ("--dataset-id", args.dataset_id),
            ("--title", args.title),
        )
        if not value
    ]
    if missing:
        raise SystemExit(
            f"{vd.MANIFEST} is absent; pass {', '.join(missing)} to generate it"
        )
    fmt = args.format or Path(args.data_file).suffix.lstrip(".").lower()
    if fmt not in vd.SUPPORTED_FORMATS:
        raise SystemExit(f"unsupported --format: {fmt!r}")
    data_file = vd.safe_relative(args.data_file, "--data-file", vd.Report())
    if data_file is None:
        raise SystemExit("--data-file must be a safe relative path")
    target = root / data_file
    if not target.is_file():
        raise SystemExit(f"data file not found: {data_file!r}")
    records = _load_records(target, fmt)
    paths = _files_in(root, {vd.MANIFEST})
    entries = []
    version_hash = hashlib.sha256()
    for relative in paths:
        path = root / relative
        digest = _digest(path)
        entries.append({"path": relative, "bytes": path.stat().st_size, "sha256": digest})
        version_hash.update(f"{relative}\0{digest}\n".encode("utf-8"))
    return {
        "datapack_version": 1,
        "dataset": args.dataset,
        "dataset_id": args.dataset_id,
        "title": args.title,
        "version": args.version or version_hash.hexdigest()[:16],
        "schema_version": args.schema_version,
        "format": fmt,
        "data_file": data_file,
        "record_count": len(records),
        "media_root": args.media_root,
        "files": entries,
    }


def write_zip(root: Path, manifest: dict, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = target.with_name(target.name + ".tmp")
    staging.unlink(missing_ok=True)
    payloads: dict[str, bytes] = {
        vd.MANIFEST: (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    }
    for entry in manifest["files"]:
        payloads[entry["path"]] = (root / entry["path"]).read_bytes()
    try:
        with zipfile.ZipFile(staging, "w", zipfile.ZIP_DEFLATED) as archive:
            for name in sorted(payloads):
                info = zipfile.ZipInfo(name, date_time=FIXED_DATE)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o600 << 16
                archive.writestr(info, payloads[name])
        os.replace(staging, target)
    finally:
        staging.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="directory holding the dataset files")
    parser.add_argument("--out", required=True, help="destination .zip")
    parser.add_argument("--dataset")
    parser.add_argument("--dataset-id")
    parser.add_argument("--title")
    parser.add_argument("--version", help="dataset version; default is a content digest")
    parser.add_argument("--schema-version", type=int, default=1)
    parser.add_argument("--format", choices=sorted(vd.SUPPORTED_FORMATS))
    parser.add_argument("--data-file", default="data/words.json")
    parser.add_argument("--media-root")
    parser.add_argument("--primary-key")
    args = parser.parse_args(argv)

    root = Path(args.source).resolve()
    if not root.is_dir():
        print(json.dumps({"ok": False, "error": f"not a directory: {str(root)!r}"}))
        return 1
    manifest_path = root / vd.MANIFEST
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            raise SystemExit(f"{vd.MANIFEST} must contain a JSON object")
    else:
        manifest = build_manifest(root, args)

    report = vd.validate_directory(root, args.primary_key, manifest_override=manifest)
    if not report.ok:
        print(json.dumps({"ok": False, "stage": "source", **report.as_dict()}, ensure_ascii=False, indent=2))
        return 1

    target = Path(args.out)
    write_zip(root, manifest, target)
    final = vd.validate_zip(target, args.primary_key)
    result = {
        "ok": final.ok,
        "stage": "archive",
        "archive": str(target),
        "archive_bytes": target.stat().st_size,
        **final.as_dict(),
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if final.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
