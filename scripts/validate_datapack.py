#!/usr/bin/env python3
"""Validate a Data Pack archive or directory against the host's intake rules.

This script is generic: it knows nothing about a particular dataset and does not import
the host application. It mirrors the host's Data Pack checks:

* archive safety: suffix allowlist, no absolute/drive/``..`` paths, no symlinks or
  encrypted entries, bounded entry count, per-file/total size and compression ratio;
* exactly one ``datapack.json`` at the archive root;
* the manifest's declared file list is complete, and every file matches its declared
  byte size and SHA-256;
* the data file parses and its record count matches ``record_count``;
* when ``--primary-key`` is supplied, every record carries that key.

Usage:
    validate_datapack.py dist/vocab4k-ai/packs/vocab4k-book-1.zip
    validate_datapack.py --dir .tmp/packs/vocab4k-book-1 --primary-key word_id
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import stat
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

MANIFEST = "datapack.json"
ALLOWED_SUFFIXES = frozenset(
    {
        ".json", ".jsonl", ".csv", ".txt", ".md",
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".avif",
        ".mp3", ".wav", ".ogg", ".m4a", ".opus", ".flac",
        ".woff", ".woff2", ".ttf", ".otf",
    }
)
MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
MAX_FILES = 5000
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_TOTAL_BYTES = 512 * 1024 * 1024
MAX_COMPRESSION_RATIO = 200
RATIO_FLOOR_BYTES = 256 * 1024
MAX_DEPTH = 12
MAX_PATH_CHARS = 240

DATASET_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SUPPORTED_FORMATS = frozenset({"json", "jsonl", "csv"})
FORMAT_SUFFIX = {"json": ".json", "jsonl": ".jsonl", "csv": ".csv"}


@dataclass
class Issue:
    code: str
    message: str
    path: str | None = None

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "path": self.path}


@dataclass
class Report:
    errors: list[Issue] = field(default_factory=list)
    warnings: list[Issue] = field(default_factory=list)
    info: dict = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return not self.errors

    def error(self, code: str, message: str, path: str | None = None) -> None:
        self.errors.append(Issue(code, message, path))

    def warn(self, code: str, message: str, path: str | None = None) -> None:
        self.warnings.append(Issue(code, message, path))

    def as_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": [item.as_dict() for item in self.errors],
            "warnings": [item.as_dict() for item in self.warnings],
            "info": self.info,
        }


def safe_relative(raw: object, label: str, report: Report) -> str | None:
    if not isinstance(raw, str) or not raw:
        report.error("path.invalid", f"{label} must be a non-empty path")
        return None
    value = raw.replace("\\", "/")
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        report.error("path.absolute", f"{label} must be relative", value)
        return None
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        report.error("path.component", f"{label} has an unsafe component", value)
        return None
    if len(parts) > MAX_DEPTH:
        report.error("path.depth", f"{label} is deeper than {MAX_DEPTH}", value)
    if len(value) > MAX_PATH_CHARS:
        report.error("path.length", f"{label} is longer than {MAX_PATH_CHARS}", value)
    return value


def _suffix(path: str) -> str:
    return Path(path).suffix.lower()


def _ratio_exceeds(size: int, compressed: int) -> bool:
    if size <= RATIO_FLOOR_BYTES:
        return False
    return size / max(compressed, 1) > MAX_COMPRESSION_RATIO


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_records(path: Path, fmt: str, report: Report) -> list | None:
    try:
        if fmt == "jsonl":
            rows = [
                json.loads(line)
                for line in path.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
        elif fmt == "csv":
            with path.open("r", encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        else:
            payload = json.loads(path.read_text(encoding="utf-8"))
            rows = payload.get("items") if isinstance(payload, dict) else payload
    except (OSError, ValueError) as exc:
        report.error("data.unreadable", f"data file is not readable {fmt}: {exc}")
        return None
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        report.error("data.shape", "data file must contain a list of objects")
        return None
    return rows


def parse_manifest(raw: object, files: set[str], report: Report) -> dict | None:
    if not isinstance(raw, dict):
        report.error("manifest.shape", "datapack.json must contain a JSON object")
        return None
    version = raw.get("datapack_version")
    if version != 1:
        report.error("manifest.version", f"unsupported datapack_version: {version!r}")
        return None
    dataset = raw.get("dataset")
    if not isinstance(dataset, str) or not DATASET_RE.match(dataset):
        report.error("manifest.dataset", "dataset must match ^[a-z0-9][a-z0-9_-]{0,63}$")
        return None
    dataset_id = raw.get("dataset_id")
    if not isinstance(dataset_id, str) or not DATASET_RE.match(dataset_id):
        report.error("manifest.dataset_id", "dataset_id must match ^[a-z0-9][a-z0-9_-]{0,63}$")
        return None
    title = raw.get("title")
    if not isinstance(title, str) or not 0 < len(title) <= 200:
        report.error("manifest.title", "title must be 1..200 characters")
    dataset_version = raw.get("version")
    if not isinstance(dataset_version, str) or not 0 < len(dataset_version) <= 64:
        report.error("manifest.data_version", "version must be 1..64 characters")
    schema_version = raw.get("schema_version")
    if not isinstance(schema_version, int) or isinstance(schema_version, bool) or not 1 <= schema_version <= 1000:
        report.error("manifest.schema", "schema_version must be an integer between 1 and 1000")
    fmt = raw.get("format")
    if fmt not in SUPPORTED_FORMATS:
        report.error("manifest.format", f"unsupported format: {fmt!r}")
        return None
    data_file = safe_relative(raw.get("data_file"), "data_file", report)
    if data_file is None:
        return None
    if data_file not in files:
        report.error("manifest.data_file", f"data_file is missing: {data_file!r}")
    if not data_file.endswith(FORMAT_SUFFIX[fmt]):
        report.error("manifest.data_file", f"data_file does not match format {fmt!r}")
    record_count = raw.get("record_count")
    if not isinstance(record_count, int) or isinstance(record_count, bool) or record_count < 0:
        report.error("manifest.record_count", "record_count must be a non-negative integer")
    media_root = raw.get("media_root")
    if media_root not in (None, ""):
        media_root = safe_relative(media_root, "media_root", report)
    entries = raw.get("files")
    if not isinstance(entries, list) or not entries:
        report.error("manifest.files", "files must be a non-empty list")
        return None
    listed: dict[str, dict] = {}
    for index, item in enumerate(entries):
        if not isinstance(item, dict):
            report.error("manifest.files", f"files[{index}] must be an object")
            continue
        path = safe_relative(item.get("path"), f"files[{index}].path", report)
        if path is None:
            continue
        if path == MANIFEST:
            report.error("manifest.files", "the manifest must not list itself")
            continue
        key = path.casefold()
        if key in listed:
            report.error("manifest.files", f"duplicate listed path: {path!r}")
            continue
        if path not in files:
            report.error("manifest.files", f"listed file is missing: {path!r}")
            continue
        size = item.get("bytes")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            report.error("manifest.files", f"{path!r} has an invalid byte size")
        digest = item.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            report.error("manifest.files", f"{path!r} has an invalid sha256")
        listed[key] = {"path": path, "bytes": size, "sha256": digest}
    unlisted = sorted(
        path for path in files if path != MANIFEST and path.casefold() not in listed
    )
    if unlisted:
        report.error("manifest.files", f"file list is incomplete: {unlisted[:5]}")
    if media_root and not any(
        item["path"].casefold().startswith(media_root.casefold() + "/")
        for item in listed.values()
    ):
        report.error("manifest.media_root", f"media_root has no files: {media_root!r}")
    return {
        "dataset": dataset,
        "dataset_id": dataset_id,
        "title": title,
        "version": dataset_version,
        "schema_version": schema_version,
        "format": fmt,
        "data_file": data_file,
        "record_count": record_count,
        "media_root": media_root,
        "files": list(listed.values()),
    }


def _verify_files(root: Path, manifest: dict, report: Report) -> None:
    for entry in manifest["files"]:
        target = root / entry["path"]
        if not target.is_file():
            report.error("file.missing", f"file disappeared: {entry['path']!r}")
            continue
        if target.stat().st_size != entry["bytes"]:
            report.error("file.size", f"size mismatch: {entry['path']!r}")
        if _sha256(target) != entry["sha256"]:
            report.error("file.sha256", f"checksum mismatch: {entry['path']!r}")


def _check_data(root: Path, manifest: dict, primary_key: str | None, report: Report) -> None:
    rows = _load_records(root / manifest["data_file"], manifest["format"], report)
    if rows is None:
        return
    report.info["records"] = len(rows)
    if len(rows) != manifest["record_count"]:
        report.error(
            "data.count",
            f"record_count says {manifest['record_count']} but the file has {len(rows)}",
        )
    if primary_key:
        missing = sum(1 for row in rows if row.get(primary_key) in (None, ""))
        if missing:
            report.error("data.primary_key", f"{missing} record(s) have no {primary_key!r}")


def validate_directory(
    directory: Path,
    primary_key: str | None = None,
    manifest_override: dict | None = None,
) -> Report:
    report = Report()
    root = directory.resolve()
    if not root.is_dir():
        report.error("root.missing", f"not a directory: {str(directory)!r}")
        return report
    files = sorted(
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file()
    )
    if manifest_override is None and MANIFEST not in files:
        report.error("manifest.missing", f"{MANIFEST} is missing from the root")
        return report
    if len(files) > MAX_FILES:
        report.error("limit.files", f"more than {MAX_FILES} entries ({len(files)})")
    total = 0
    seen: set[str] = set()
    for relative in files:
        normalized = safe_relative(relative, relative, report)
        if normalized is None:
            continue
        key = normalized.casefold()
        if key in seen:
            report.error("path.duplicate", f"duplicate entry path: {normalized!r}", normalized)
            continue
        seen.add(key)
        if _suffix(normalized) not in ALLOWED_SUFFIXES:
            report.error("suffix.refused", f"unsupported suffix: {normalized!r}", normalized)
        size = (root / normalized).stat().st_size
        total += size
        if size > MAX_FILE_BYTES:
            report.error("limit.file_bytes", f"entry exceeds {MAX_FILE_BYTES} bytes", normalized)
    if total > MAX_TOTAL_BYTES:
        report.error("limit.total_bytes", f"the pack expands beyond {MAX_TOTAL_BYTES} bytes")
    if manifest_override is not None:
        raw = manifest_override
    else:
        try:
            raw = json.loads((root / MANIFEST).read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            report.error("manifest.unreadable", f"{MANIFEST} is not valid JSON: {exc}")
            return report
    manifest = parse_manifest(raw, set(seen), report)
    if manifest is None:
        return report
    _verify_files(root, manifest, report)
    _check_data(root, manifest, primary_key, report)
    report.info.update(
        {
            "root": str(root),
            "files": len(files),
            "total_bytes": total,
            "dataset_id": manifest["dataset_id"],
            "title": manifest["title"],
            "version": manifest["version"],
            "schema_version": manifest["schema_version"],
            "record_count": manifest["record_count"],
            "media_root": manifest["media_root"],
        }
    )
    return report


def validate_zip(path: Path, primary_key: str | None = None) -> Report:
    report = Report()
    archive_path = path.resolve()
    if not archive_path.is_file():
        report.error("root.missing", f"not a file: {str(path)!r}")
        return report
    if archive_path.stat().st_size > MAX_ARCHIVE_BYTES:
        report.error("limit.archive_bytes", f"archive exceeds {MAX_ARCHIVE_BYTES} bytes")
        return report
    with zipfile.ZipFile(archive_path) as archive:
        infos = [item for item in archive.infolist() if not item.is_dir()]
        if len(infos) > MAX_FILES:
            report.error("limit.files", f"more than {MAX_FILES} entries ({len(infos)})")
        seen: set[str] = set()
        total = 0
        compressed_total = 0
        for info in infos:
            normalized = safe_relative(info.filename, info.filename, report)
            if normalized is None:
                continue
            key = normalized.casefold()
            if key in seen:
                report.error("path.duplicate", f"duplicate entry path: {normalized!r}", normalized)
                continue
            seen.add(key)
            if _suffix(normalized) not in ALLOWED_SUFFIXES:
                report.error("suffix.refused", f"unsupported suffix: {normalized!r}", normalized)
            mode = info.external_attr >> 16
            file_type = stat.S_IFMT(mode)
            if file_type == stat.S_IFLNK:
                report.error("entry.symlink", f"symlink refused: {normalized!r}", normalized)
            elif file_type not in (0, stat.S_IFREG):
                report.error("entry.type", f"special-file refused: {normalized!r}", normalized)
            if info.flag_bits & 0x1:
                report.error("entry.encrypted", f"encrypted entry refused: {normalized!r}", normalized)
            if info.file_size > MAX_FILE_BYTES:
                report.error("limit.file_bytes", f"entry exceeds {MAX_FILE_BYTES} bytes", normalized)
            if _ratio_exceeds(info.file_size, info.compress_size):
                report.error("limit.ratio", f"entry exceeds the compression ratio", normalized)
            total += info.file_size
            compressed_total += info.compress_size
        if total > MAX_TOTAL_BYTES:
            report.error("limit.total_bytes", f"the pack expands beyond {MAX_TOTAL_BYTES} bytes")
        if _ratio_exceeds(total, compressed_total):
            report.error("limit.ratio", "the archive exceeds the total compression ratio")
        if MANIFEST not in seen:
            report.error("manifest.missing", f"{MANIFEST} is missing from the archive root")
            return report
        try:
            raw = json.loads(archive.read(MANIFEST).decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            report.error("manifest.unreadable", f"{MANIFEST} is not valid JSON: {exc}")
            return report
        manifest = parse_manifest(raw, seen, report)
        if manifest is None:
            return report
        for entry in manifest["files"]:
            try:
                data = archive.read(entry["path"])
            except KeyError:
                report.error("file.missing", f"file is missing: {entry['path']!r}")
                continue
            if len(data) != entry["bytes"]:
                report.error("file.size", f"size mismatch: {entry['path']!r}")
            if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                report.error("file.sha256", f"checksum mismatch: {entry['path']!r}")
        if manifest["data_file"] not in seen:
            return report
        temp_root = Path(__file__).resolve().parent.parent / ".tmp" / "datapack-check"
        temp_root.mkdir(parents=True, exist_ok=True)
        data_path = temp_root / "data-file"
        data_path.write_bytes(archive.read(manifest["data_file"]))
        try:
            rows = _load_records(data_path, manifest["format"], report)
            if rows is not None:
                report.info["records"] = len(rows)
                if len(rows) != manifest["record_count"]:
                    report.error(
                        "data.count",
                        f"record_count says {manifest['record_count']} but the file has {len(rows)}",
                    )
                if primary_key:
                    missing = sum(1 for row in rows if row.get(primary_key) in (None, ""))
                    if missing:
                        report.error("data.primary_key", f"{missing} record(s) have no {primary_key!r}")
        finally:
            data_path.unlink(missing_ok=True)
    report.info.update(
        {
            "archive": str(archive_path),
            "archive_bytes": archive_path.stat().st_size,
            "files": len(seen),
            "total_bytes": total,
            "dataset_id": manifest["dataset_id"],
            "title": manifest["title"],
            "version": manifest["version"],
            "schema_version": manifest["schema_version"],
            "record_count": manifest["record_count"],
            "media_root": manifest["media_root"],
        }
    )
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", nargs="?", help="Data Pack .zip")
    parser.add_argument("--dir", help="validate a staged directory instead of a zip")
    parser.add_argument("--primary-key", help="optional record key required on every row")
    args = parser.parse_args(argv)
    if bool(args.archive) == bool(args.dir):
        parser.error("pass exactly one of archive or --dir")
    report = (
        validate_directory(Path(args.dir), args.primary_key)
        if args.dir
        else validate_zip(Path(args.archive), args.primary_key)
    )
    print(json.dumps(report.as_dict(), ensure_ascii=False, indent=2))
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
