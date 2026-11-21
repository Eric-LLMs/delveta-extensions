#!/usr/bin/env python3
"""Convert the read-only vocabulary course into a demo core and six Data Packs.

Input is an Anki package. It is never modified: the collection database and the media
mapping are read directly from the archive. The output has two, deliberately separate,
halves:

* the extension package gets a 5-word demo (``data/words.json``) and only the media
  those five words use (``ui/media/<unit>/<file>``), so the install stays small;
* ``dist/vocab4k-ai/packs/vocab4k-book-1..6.zip`` are generic Delveta Data Packs. Each
  carries one book's records (``data/words.json``), its media
  (``media/<unit>/<file>``) and a ``datapack.json`` with the file list, sizes and
  SHA-256 digests.

Reports are written to ``build/conversion_report.json`` and
``extensions/vocab4k-ai/docs/CONVERSION_REPORT.md``
and include a per-book breakdown: records, media, bytes, missing files, duplicate words
and the actual distribution (which is measured, never assumed to be equal).

The converter refuses to promote partial output: any broken reference, missing media
entry or unreadable note aborts the run before existing files are replaced.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import io
import json
import os
import re
import shutil
import sqlite3
import struct
import sys
import unicodedata
import zipfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from PIL import Image

GENERATOR_VERSION = "vocab4k-convert-2"
DATASET_SCHEMA_VERSION = 1
DATAPACK_SCHEMA_VERSION = 1
PACK_DATASET = "words"
DEMO_WORD_COUNT = 5
BOOKS = tuple(range(1, 7))
PACK_ZIP_DATE = (1980, 1, 1, 0, 0, 0)

COLLECTION_ENTRY = "collection.anki21"
MEDIA_MAP_ENTRY = "media"

#: Field names used by the deck model. The order is the note field order.
NOTE_FIELDS = (
    "UID",
    "Word",
    "IPA",
    "Image",
    "Example",
    "ExampleZH",
    "MeaningZH",
    "Sound",
    "Sound_Example",
    "Meaning",
    "Sound_Example_Dur",
    "Sound_Dur",
)

IMAGE_REF = re.compile(r"<img\b[^>]*\bsrc\s*=\s*[\"']([^\"']+)[\"']", re.IGNORECASE)
SOUND_REF = re.compile(r"\[sound:([^\]]+)\]", re.IGNORECASE)
TAG_REF = re.compile(r"<[^>]+>")
#: ``01_0001.webp`` or ``01_0001-<content hash>.webp``. The two-digit prefix is
#: the unit inside the current book; the four-digit number is the global word index.
MEDIA_NAME = re.compile(
    r"^(\d{2})_(\d{4})(_example)?(-[0-9a-f]{6,})?\.(mp3|webp)$", re.IGNORECASE
)
SAFE_MEDIA_NAME = re.compile(r"[^a-z0-9._-]+")

MEDIA_TYPES = {
    "mp3": "audio",
    "webp": "image",
}

MPEG1_BITRATES = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
MPEG2_BITRATES = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
SAMPLE_RATES = {
    3: (44100, 48000, 32000),  # MPEG 1
    2: (22050, 24000, 16000),  # MPEG 2
    0: (11025, 12000, 8000),   # MPEG 2.5
}


@dataclass
class Report:
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    duplicate_words: list[dict] = field(default_factory=list)
    unused_media: list[dict] = field(default_factory=list)
    duration_mismatches: list[dict] = field(default_factory=list)
    notes_read: int = 0
    cards_read: int = 0
    words_emitted: int = 0
    media_referenced: int = 0
    media_copied: int = 0
    media_bytes: int = 0
    media_by_type: Counter = field(default_factory=Counter)
    media_bytes_by_type: Counter = field(default_factory=Counter)
    image_dimensions: Counter = field(default_factory=Counter)
    empty_fields: Counter = field(default_factory=Counter)
    hashed_media: Counter = field(default_factory=Counter)
    books: list[dict] = field(default_factory=list)
    demo: dict | None = None

    def error(self, message: str) -> None:
        self.errors.append(message)

    def warn(self, message: str) -> None:
        self.warnings.append(message)


def strip_markup(value: str) -> str:
    text = TAG_REF.sub("", value or "")
    text = html.unescape(text)
    return " ".join(text.split())


def safe_media_name(name: str) -> str:
    normalized = unicodedata.normalize("NFC", name).lower()
    normalized = normalized.replace("\\", "/").split("/")[-1]
    stem, dot, suffix = normalized.rpartition(".")
    stem = SAFE_MEDIA_NAME.sub("_", stem).strip("_") or "media"
    suffix = SAFE_MEDIA_NAME.sub("", suffix)
    return f"{stem}.{suffix}" if dot else stem


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_collection(db_path: Path) -> tuple[dict, list[sqlite3.Row], list[sqlite3.Row], dict]:
    connection = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    try:
        collection_row = connection.execute("select models, decks from col").fetchone()
        if collection_row is None:
            raise RuntimeError("the collection database has no col row")
        models = json.loads(collection_row["models"])
        decks = json.loads(collection_row["decks"])
        notes = connection.execute(
            "select id, mid, tags, flds from notes order by id"
        ).fetchall()
        cards = connection.execute("select id, nid from cards").fetchall()
        return models, notes, cards, decks
    finally:
        connection.close()


def field_names(models: dict, mid: object, report: Report) -> list[str]:
    model = models.get(str(mid))
    if not model:
        report.error(f"note references unknown model id {mid!r}")
        return list(NOTE_FIELDS)
    names = [item.get("name", "") for item in model.get("flds", [])]
    missing = [name for name in NOTE_FIELDS if name not in names]
    if missing:
        report.error(f"model {model.get('name')!r} lacks fields: {missing}")
    return names


def parse_mp3_duration(data: bytes) -> float | None:
    """Return the audio duration from an MPEG frame header / Xing tag."""
    position = 0
    if data[:3] == b"ID3" and len(data) >= 10:
        size = (
            ((data[6] & 0x7F) << 21)
            | ((data[7] & 0x7F) << 14)
            | ((data[8] & 0x7F) << 7)
            | (data[9] & 0x7F)
        )
        position = 10 + size
        if data[5] & 0x10:
            position += 10

    header_at = None
    limit = min(len(data) - 4, position + 65536)
    while position < limit:
        if data[position] == 0xFF and (data[position + 1] & 0xE0) == 0xE0:
            header = data[position:position + 4]
            version = (header[1] >> 3) & 0x03
            layer = (header[1] >> 1) & 0x03
            bitrate_index = (header[2] >> 4) & 0x0F
            rate_index = (header[2] >> 2) & 0x03
            if version in SAMPLE_RATES and layer == 1 and 0 < bitrate_index < 15 and rate_index < 3:
                header_at = position
                break
        position += 1
    if header_at is None:
        return None

    header = data[header_at:header_at + 4]
    version = (header[1] >> 3) & 0x03
    bitrate_index = (header[2] >> 4) & 0x0F
    rate_index = (header[2] >> 2) & 0x03
    channel_mode = (header[3] >> 6) & 0x03
    sample_rate = SAMPLE_RATES[version][rate_index]
    samples_per_frame = 1152 if version == 3 else 576
    bitrate = (MPEG1_BITRATES if version == 3 else MPEG2_BITRATES)[bitrate_index] * 1000

    side_info = 32 if channel_mode != 3 else 17
    if version != 3:
        side_info = 17 if channel_mode != 3 else 9
    xing_at = header_at + 4 + side_info
    if data[xing_at:xing_at + 4] in (b"Xing", b"Info"):
        flags = struct.unpack(">I", data[xing_at + 4:xing_at + 8])[0]
        cursor = xing_at + 8
        if flags & 0x0001:
            frames = struct.unpack(">I", data[cursor:cursor + 4])[0]
            if frames:
                return frames * samples_per_frame / sample_rate
    if bitrate:
        audio_bytes = max(0, len(data) - header_at)
        return audio_bytes * 8 / bitrate
    return None


def media_kind(data: bytes) -> str:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:3] == b"ID3":
        return "mp3"
    if len(data) > 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0:
        return "mp3"
    return "unknown"


def media_index(name: str) -> int | None:
    pattern = MEDIA_NAME.match(name)
    return int(pattern.group(2)) if pattern else None


def build_records(
    models: dict,
    notes: list[sqlite3.Row],
    media_map: dict[str, str],
    report: Report,
) -> list[dict]:
    records: list[dict] = []
    seen_uids: dict[str, str] = {}
    seen_indexes: dict[int, str] = {}
    for position, note in enumerate(notes, 1):
        names = field_names(models, note["mid"], report)
        values = (note["flds"] or "").split("\x1f")
        if len(values) != len(names):
            report.error(
                f"note {note['id']} has {len(values)} fields but model declares {len(names)}"
            )
            values = (values + [""] * len(names))[: len(names)]
        row = dict(zip(names, values))

        for name in ("Word", "Meaning", "Example", "MeaningZH", "ExampleZH"):
            if not strip_markup(row.get(name, "")):
                report.empty_fields[name] += 1

        images = IMAGE_REF.findall(row.get("Image", ""))
        word_sounds = SOUND_REF.findall(row.get("Sound", ""))
        example_sounds = SOUND_REF.findall(row.get("Sound_Example", ""))
        if len(images) != 1:
            report.error(f"note {note['id']} declares {len(images)} image refs")
        if len(word_sounds) != 1:
            report.error(f"note {note['id']} declares {len(word_sounds)} word audio refs")
        if len(example_sounds) != 1:
            report.error(
                f"note {note['id']} declares {len(example_sounds)} example audio refs"
            )
        if len(images) != 1 or len(word_sounds) != 1 or len(example_sounds) != 1:
            continue

        image_name = images[0].replace("\\", "/").split("/")[-1]
        word_audio_name = word_sounds[0].replace("\\", "/").split("/")[-1]
        example_audio_name = example_sounds[0].replace("\\", "/").split("/")[-1]
        for name in (image_name, word_audio_name, example_audio_name):
            if name not in media_map:
                report.error(f"note {note['id']} references unmapped media {name!r}")

        image_match = MEDIA_NAME.match(image_name)
        if not image_match:
            report.error(f"note {note['id']} uses a non-standard image name {image_name!r}")
            continue
        if "-" in image_name.rsplit(".", 1)[0]:
            report.hashed_media["image"] += 1
        if len(image_match.group(1)) == 2 and int(image_match.group(1)) == 0:
            report.error(f"note {note['id']} uses image {image_name!r} with unit 00")

        index_global = media_index(word_audio_name)
        if index_global is None:
            report.error(
                f"note {note['id']} uses non-standard word audio name {word_audio_name!r}"
            )
            continue
        if index_global != position:
            report.warn(
                f"note {note['id']} is at position {position} but its media index is "
                f"{index_global}"
            )
        if index_global in seen_indexes:
            report.error(
                f"duplicate global index {index_global} on notes "
                f"{seen_indexes[index_global]} and {note['id']}"
            )
        seen_indexes.setdefault(index_global, str(note["id"]))

        book = (index_global - 1) // 600 + 1
        unit = ((index_global - 1) // 20) % 30 + 1
        index_in_unit = (index_global - 1) % 20 + 1
        unit_key = f"b{book:02d}u{unit:02d}"
        if int(image_match.group(1)) != unit:
            report.warn(
                f"note {note['id']} image prefix {image_match.group(1)} does not match "
                f"unit {unit:02d}"
            )
        if book not in BOOKS:
            report.error(
                f"note {note['id']} global index {index_global} falls outside the six books"
            )

        uid = strip_markup(row.get("UID", ""))
        if uid:
            if uid in seen_uids:
                report.error(
                    f"duplicate UID {uid!r} on notes {seen_uids[uid]} and {note['id']}"
                )
                continue
            seen_uids[uid] = str(note["id"])
        word_id = uid or f"w{index_global:04d}"

        def duration(name: str) -> float | None:
            raw = strip_markup(row.get(name, ""))
            try:
                value = float(raw)
            except (TypeError, ValueError):
                report.warn(f"note {note['id']} has non-numeric {name}={raw!r}")
                return None
            if value <= 0:
                report.warn(f"note {note['id']} has non-positive {name}={raw!r}")
                return None
            return round(value, 3)

        records.append(
            {
                "word_id": word_id,
                "uid": uid,
                "book": book,
                "unit": unit,
                "unit_key": unit_key,
                "unit_label": f"Book {book} · Unit {unit}",
                "index_in_unit": index_in_unit,
                "index_global": index_global,
                "word": strip_markup(row.get("Word", "")),
                "ipa": strip_markup(row.get("IPA", "")),
                "meaning": strip_markup(row.get("Meaning", "")),
                "meaning_zh": strip_markup(row.get("MeaningZH", "")),
                "example": strip_markup(row.get("Example", "")),
                "example_zh": strip_markup(row.get("ExampleZH", "")),
                "image": image_name,
                "audio_word": word_audio_name,
                "audio_example": example_audio_name,
                "duration_word": duration("Sound_Dur"),
                "duration_example": duration("Sound_Example_Dur"),
                "_note_id": note["id"],
            }
        )
    records.sort(key=lambda item: item["index_global"])
    return records


def collect_media(
    archive: zipfile.ZipFile,
    records: list[dict],
    filename_to_entry: dict[str, str],
    media_stage: Path,
    *,
    asset_prefix: str,
    report: Report,
    label: str,
) -> dict[str, str]:
    """Copy referenced media to a staging tree; return original name -> asset path."""
    referenced: dict[str, str] = {}
    name_unit: dict[str, str] = {}
    declared_duration: dict[str, float | None] = {}
    for record in records:
        for key, expected in (
            ("image", "webp"),
            ("audio_word", "mp3"),
            ("audio_example", "mp3"),
        ):
            name = record[key]
            referenced.setdefault(name, expected)
            name_unit.setdefault(name, record["unit_key"])
        declared_duration[record["audio_word"]] = record["duration_word"]
        declared_duration[record["audio_example"]] = record["duration_example"]
    report.media_referenced += len(referenced)

    paths: dict[str, str] = {}
    for name, expected in sorted(referenced.items()):
        entry = filename_to_entry.get(name)
        if entry is None:
            report.error(f"{label}: media map has no entry for referenced file {name!r}")
            continue
        try:
            data = archive.read(entry)
        except KeyError:
            report.error(f"{label}: archive entry {entry!r} for {name!r} is missing")
            continue
        kind = media_kind(data)
        if kind != expected:
            report.error(f"{label}: {name!r} is {kind}, expected {expected}")
            continue
        if expected == "webp":
            try:
                with Image.open(io.BytesIO(data)) as image:
                    report.image_dimensions[f"{image.width}x{image.height}"] += 1
                    image.verify()
            except Exception as exc:  # noqa: BLE001 - report the actual decoder error
                report.error(f"{label}: {name!r} is not a readable WebP image: {exc}")
                continue

        safe = safe_media_name(name)
        unit_key = name_unit.get(name, "b00u00")
        asset_path = f"{asset_prefix}/{unit_key}/{safe}"
        destination = media_stage / unit_key / safe
        if destination.exists():
            report.error(f"{label}: media name collision after normalization: {name!r}")
            continue
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
        paths[name] = asset_path
        report.media_copied += 1
        report.media_bytes += len(data)
        report.media_by_type[expected] += 1
        report.media_bytes_by_type[expected] += len(data)

        declared = declared_duration.get(name)
        if expected == "mp3" and declared:
            measured = parse_mp3_duration(data)
            if measured is not None:
                tolerance = max(0.35, declared * 0.12)
                if abs(measured - declared) > tolerance:
                    report.duration_mismatches.append(
                        {
                            "file": name,
                            "label": label,
                            "declared_seconds": declared,
                            "measured_seconds": round(measured, 3),
                        }
                    )
    return paths


def dataset_items(
    records: list[dict],
    media_paths: dict[str, str],
    report: Report,
    label: str,
) -> list[dict]:
    items: list[dict] = []
    for record in records:
        image = media_paths.get(record["image"])
        word_audio = media_paths.get(record["audio_word"])
        example_audio = media_paths.get(record["audio_example"])
        if not (image and word_audio and example_audio):
            report.error(f"{label}: word {record['word_id']!r} lacks packaged media")
            continue
        items.append(
            {
                "word_id": record["word_id"],
                "uid": record["uid"],
                "book": record["book"],
                "unit": record["unit"],
                "unit_key": record["unit_key"],
                "unit_label": record["unit_label"],
                "index_in_unit": record["index_in_unit"],
                "index_global": record["index_global"],
                "word": record["word"],
                "ipa": record["ipa"],
                "meaning": record["meaning"],
                "meaning_zh": record["meaning_zh"],
                "example": record["example"],
                "example_zh": record["example_zh"],
                "image": image,
                "audio_word": word_audio,
                "audio_example": example_audio,
                "duration_word": record["duration_word"],
                "duration_example": record["duration_example"],
            }
        )
    return items


def build_payload(
    items: list[dict],
    units: list[dict],
    source_meta: dict,
) -> tuple[dict, str]:
    canonical = json.dumps(items, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    dataset_version = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    payload = {
        "schema_version": DATASET_SCHEMA_VERSION,
        "dataset_version": dataset_version,
        "generator": GENERATOR_VERSION,
        "source": source_meta,
        "units": units,
        "items": items,
    }
    return payload, dataset_version


def write_json(target: Path, payload: dict) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(target.name + ".tmp")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )
    os.replace(temporary, target)
    return target.stat().st_size


def unit_summary(records: list[dict]) -> list[dict]:
    grouped: dict[str, list[dict]] = defaultdict(list)
    for record in records:
        grouped[record["unit_key"]].append(record)
    units: list[dict] = []
    for unit_key in sorted(grouped):
        words = sorted(grouped[unit_key], key=lambda item: item["index_in_unit"])
        head = words[0]
        units.append(
            {
                "id": unit_key,
                "book": head["book"],
                "unit": head["unit"],
                "label": head["unit_label"],
                "word_count": len(words),
                "first_index": head["index_global"],
                "last_index": words[-1]["index_global"],
            }
        )
    return units


def duplicate_word_report(records: list[dict]) -> list[dict]:
    groups: dict[str, list[dict]] = defaultdict(list)
    for record in records:
        groups[record["word"].strip().lower()].append(record)
    duplicates: list[dict] = []
    for word, rows in groups.items():
        if len(rows) > 1:
            duplicates.append(
                {
                    "word": rows[0]["word"],
                    "entries": [
                        {
                            "word_id": row["word_id"],
                            "unit": row["unit"],
                            "meaning": row["meaning"],
                            "meaning_zh": row["meaning_zh"],
                        }
                        for row in rows
                    ],
                }
            )
    return sorted(duplicates, key=lambda item: item["word"])


def detect_unused_media(
    filename_to_entry: dict[str, str],
    archive: zipfile.ZipFile,
    records: list[dict],
    report: Report,
) -> None:
    used = set()
    for record in records:
        used.update((record["image"], record["audio_word"], record["audio_example"]))
    for name in sorted(set(filename_to_entry) - used):
        entry = filename_to_entry[name]
        try:
            data = archive.read(entry)
        except KeyError:
            report.error(f"media map names a missing archive entry {entry!r} for {name!r}")
            continue
        suffix = name.rsplit(".", 1)[-1].lower()
        report.unused_media.append({"file": name, "type": suffix, "bytes": len(data)})


def datapack_manifest(
    pack_root: Path,
    *,
    dataset_id: str,
    title: str,
    dataset_version: str,
    record_count: int,
) -> dict:
    files: list[dict] = []
    for path in sorted(pack_root.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(pack_root).as_posix()
        if relative == "datapack.json":
            continue
        files.append(
            {
                "path": relative,
                "bytes": path.stat().st_size,
                "sha256": sha256_file(path),
            }
        )
    return {
        "datapack_version": DATAPACK_SCHEMA_VERSION,
        "dataset": PACK_DATASET,
        "dataset_id": dataset_id,
        "title": title,
        "version": dataset_version,
        "schema_version": DATASET_SCHEMA_VERSION,
        "format": "json",
        "data_file": "data/words.json",
        "record_count": record_count,
        "media_root": "media",
        "files": files,
    }


def write_pack_zip(pack_root: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(target.name + ".tmp")
    if temporary.exists():
        temporary.unlink()
    with zipfile.ZipFile(
        temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
    ) as archive:
        for path in sorted(pack_root.rglob("*")):
            if not path.is_file():
                continue
            relative = path.relative_to(pack_root).as_posix()
            info = zipfile.ZipInfo(relative, date_time=PACK_ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, path.read_bytes())
    os.replace(temporary, target)


def verify_pack_zip(target: Path, pack_root: Path, record_count: int) -> None:
    expected = {
        path.relative_to(pack_root).as_posix()
        for path in pack_root.rglob("*")
        if path.is_file()
    }
    with zipfile.ZipFile(target) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise RuntimeError(f"{target.name}: duplicate archive entries")
        if set(names) != expected:
            missing = sorted(expected - set(names))[:5]
            extra = sorted(set(names) - expected)[:5]
            raise RuntimeError(
                f"{target.name}: archive entries differ (missing {missing}, extra {extra})"
            )
        if archive.testzip() is not None:
            raise RuntimeError(f"{target.name}: an archive entry failed its CRC check")
        raw = json.loads(archive.read("datapack.json").decode("utf-8"))
        if raw.get("record_count") != record_count:
            raise RuntimeError(f"{target.name}: datapack record_count disagrees")


def measure_tree(root: Path) -> tuple[int, int]:
    files = 0
    total = 0
    for path in root.rglob("*"):
        if path.is_file():
            files += 1
            total += path.stat().st_size
    return files, total


def write_reports(
    report: Report,
    *,
    report_json: Path,
    report_md: Path,
    source: Path,
    source_sha256: str,
    collection_sha256: str,
    media_map_sha256: str,
    media_entry_count: int,
    records: list[dict],
    dataset_path: Path | None,
    dataset_version: str | None,
    dataset_bytes: int,
    out_dir: Path,
    packs: list[dict],
) -> dict:
    def capped(items: list) -> list:
        return items[:200]

    payload = {
        "generator": GENERATOR_VERSION,
        "source": {
            "file": source.name,
            "bytes": source.stat().st_size,
            "sha256": source_sha256,
        },
        "collection": {
            "sha256": collection_sha256,
            "notes": report.notes_read,
            "cards": report.cards_read,
        },
        "media_map": {
            "sha256": media_map_sha256,
            "entries": media_entry_count,
        },
        "demo": report.demo,
        "demo_dataset": {
            "path": str(dataset_path.relative_to(out_dir)).replace("\\", "/")
            if dataset_path
            else None,
            "version": dataset_version,
            "words": report.demo.get("records") if report.demo else 0,
            "bytes": dataset_bytes,
        },
        "packs": packs,
        "media": {
            "referenced": report.media_referenced,
            "copied": report.media_copied,
            "bytes": report.media_bytes,
            "by_type": dict(report.media_by_type),
            "bytes_by_type": dict(report.media_bytes_by_type),
            "image_dimensions": dict(report.image_dimensions),
        },
        "empty_fields": dict(report.empty_fields),
        "hashed_media_names": dict(report.hashed_media),
        "errors": capped(report.errors),
        "error_count": len(report.errors),
        "warnings": capped(report.warnings),
        "warning_count": len(report.warnings),
        "duplicate_words": report.duplicate_words,
        "unused_media": capped(report.unused_media),
        "unused_media_count": len(report.unused_media),
        "duration_mismatches": capped(report.duration_mismatches),
        "duration_mismatch_count": len(report.duration_mismatches),
    }
    report_json.parent.mkdir(parents=True, exist_ok=True)
    report_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    lines: list[str] = []
    lines.append("# Course conversion report")
    lines.append("")
    lines.append(f"- Generator: `{GENERATOR_VERSION}`")
    lines.append(f"- Source package: `{source.name}` ({source.stat().st_size:,} bytes)")
    lines.append(f"- Source SHA-256: `{source_sha256}`")
    lines.append(f"- Collection SHA-256: `{collection_sha256}`")
    lines.append(f"- Media map SHA-256: `{media_map_sha256}`")
    lines.append("")
    lines.append("## Output split")
    lines.append("")
    lines.append("The extension package carries only the demo; each book is a separate Data Pack.")
    lines.append("")
    lines.append("| Item | Value |")
    lines.append("| --- | --- |")
    lines.append(f"| Notes read | {report.notes_read:,} |")
    lines.append(f"| Cards read | {report.cards_read:,} |")
    lines.append(f"| Records built | {report.words_emitted:,} |")
    lines.append(f"| Demo words | {(report.demo or {}).get('records', 0):,} |")
    lines.append(f"| Data Packs | {len(packs):,} |")
    lines.append(f"| Packed words | {sum(item['records'] for item in packs):,} |")
    lines.append(f"| Demo dataset bytes | {dataset_bytes:,} |")
    lines.append(f"| Demo dataset version | `{dataset_version}` |")
    lines.append(f"| Media entries in map | {media_entry_count:,} |")
    lines.append(f"| Referenced media | {report.media_referenced:,} |")
    lines.append(f"| Copied media (demo + packs) | {report.media_copied:,} |")
    lines.append(f"| Copied media bytes | {report.media_bytes:,} |")
    for kind, count in sorted(report.media_by_type.items()):
        lines.append(f"| {kind} files | {count:,} ({report.media_bytes_by_type[kind]:,} bytes) |")
    lines.append("")
    lines.append("## Per-book result")
    lines.append("")
    lines.append("| Book | Records | Units | Media files | Media bytes | Pack bytes | Zip bytes | Duplicate words | Missing media | Dataset version |")
    lines.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    if report.demo:
        lines.append(
            f"| Demo | {report.demo['records']:,} | {report.demo['units']:,} | "
            f"{report.demo['media_files']:,} | {report.demo['media_bytes']:,} | "
            f"{report.demo['data_bytes']:,} | — | — | {report.demo['missing_media']:,} | "
            f"`{report.demo['version']}` |"
        )
    for item in packs:
        lines.append(
            f"| Book {item['book']} | {item['records']:,} | {item['units']:,} | "
            f"{item['media_files']:,} | {item['media_bytes']:,} | {item['pack_bytes']:,} | "
            f"{item['zip_bytes']:,} | {item['duplicate_words']:,} | "
            f"{item['missing_media']:,} | `{item['version']}` |"
        )
    lines.append("")
    counts = {item["book"]: item["records"] for item in packs}
    if counts:
        expected = report.words_emitted / len(counts)
        uneven = {
            book: count for book, count in sorted(counts.items()) if count != round(expected)
        }
        lines.append(
            f"Measured distribution: {', '.join(f'Book {book}={count}' for book, count in sorted(counts.items()))}. "
            + (
                "The books are not equal; the converter kept the measured split."
                if uneven
                else "All books have the same record count."
            )
        )
        lines.append("")
    lines.append("## Exceptions")
    lines.append("")
    lines.append(f"- Errors: **{len(report.errors)}**")
    lines.append(f"- Warnings: **{len(report.warnings)}**")
    lines.append(f"- Duplicate word strings: **{len(report.duplicate_words)}**")
    lines.append(f"- Unused media files: **{len(report.unused_media)}**")
    lines.append(f"- Content-hashed media names: **{sum(report.hashed_media.values())}**")
    lines.append(f"- Declared/measured audio duration mismatches: **{len(report.duration_mismatches)}**")
    lines.append("")
    if report.empty_fields:
        lines.append("### Empty note fields")
        lines.append("")
        for name, count in sorted(report.empty_fields.items()):
            lines.append(f"- `{name}`: {count:,}")
        lines.append("")
    if report.errors:
        lines.append("### Errors")
        lines.append("")
        for message in capped(report.errors):
            lines.append(f"- {message}")
        if len(report.errors) > 200:
            lines.append(f"- … {len(report.errors) - 200} more (see the JSON report)")
        lines.append("")
    if report.warnings:
        lines.append("### Warnings")
        lines.append("")
        for message in capped(report.warnings):
            lines.append(f"- {message}")
        if len(report.warnings) > 200:
            lines.append(f"- … {len(report.warnings) - 200} more (see the JSON report)")
        lines.append("")
    if report.duplicate_words:
        lines.append("### Duplicate word strings")
        lines.append("")
        lines.append("These are kept as separate records; both entries stay in the dataset.")
        lines.append("")
        for item in report.duplicate_words:
            entries = ", ".join(
                f"`{entry['word_id']}`" for entry in item["entries"]
            )
            lines.append(f"- {item['word']}: {entries}")
        lines.append("")
    if report.unused_media:
        lines.append("### Unused media")
        lines.append("")
        for item in capped(report.unused_media):
            lines.append(f"- `{item['file']}` ({item['type']}, {item['bytes']:,} bytes)")
        lines.append("")
    if report.duration_mismatches:
        lines.append("### Duration mismatches")
        lines.append("")
        for item in capped(report.duration_mismatches):
            lines.append(
                f"- `{item['file']}` ({item.get('label', '')}): declared "
                f"{item['declared_seconds']}s, measured {item['measured_seconds']}s"
            )
        lines.append("")

    report_md.parent.mkdir(parents=True, exist_ok=True)
    report_md.write_text("\n".join(lines), encoding="utf-8")
    return payload


def build_pack(
    *,
    book: int,
    rows: list[dict],
    archive: zipfile.ZipFile,
    filename_to_entry: dict[str, str],
    work_root: Path,
    report: Report,
) -> tuple[dict | None, Path | None]:
    label = f"book-{book}"
    pack_root = work_root / "packs" / f"vocab4k-book-{book}"
    pack_root.mkdir(parents=True, exist_ok=True)
    media_paths = collect_media(
        archive,
        rows,
        filename_to_entry,
        pack_root / "media",
        asset_prefix="media",
        report=report,
        label=label,
    )
    items = dataset_items(rows, media_paths, report, label)
    units = unit_summary(rows)
    missing = sum(1 for row in rows if row["word_id"] not in {item["word_id"] for item in items})
    payload, version = build_payload(
        items,
        units,
        {
            "package": f"vocab4k-book-{book}",
            "book": book,
        },
    )
    write_json(pack_root / "data" / "words.json", payload)
    manifest = datapack_manifest(
        pack_root,
        dataset_id=f"vocab4k-book-{book}",
        title=f"Book {book}",
        dataset_version=version,
        record_count=len(items),
    )
    (pack_root / "datapack.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    pack_files, pack_bytes = measure_tree(pack_root)
    zip_target = work_root / "zips" / f"vocab4k-book-{book}.zip"
    write_pack_zip(pack_root, zip_target)
    verify_pack_zip(zip_target, pack_root, len(items))
    media_files, media_bytes = measure_tree(pack_root / "media")
    duplicates = duplicate_word_report(rows)
    meta = {
        "book": book,
        "dataset_id": f"vocab4k-book-{book}",
        "title": f"Book {book}",
        "version": version,
        "records": len(items),
        "units": len(units),
        "media_files": media_files,
        "media_bytes": media_bytes,
        "pack_files": pack_files,
        "pack_bytes": pack_bytes,
        "zip_bytes": zip_target.stat().st_size,
        "zip_sha256": sha256_file(zip_target),
        "duplicate_words": len(duplicates),
        "missing_media": missing,
        "missing_word_ids": sorted(
            row["word_id"] for row in rows
            if row["word_id"] not in {item["word_id"] for item in items}
        )[:200],
        "first_index": rows[0]["index_global"] if rows else None,
        "last_index": rows[-1]["index_global"] if rows else None,
    }
    return meta, zip_target


def convert(args: argparse.Namespace) -> int:
    source = Path(args.source).resolve()
    out_dir = Path(args.out).resolve()
    packs_out = Path(args.packs_out).resolve()
    work_dir = Path(args.work_dir).resolve()
    report_json = Path(args.report_json).resolve()
    report_md = Path(args.report_md).resolve()

    if not source.is_file():
        print(f"source package not found: {source}", file=sys.stderr)
        return 2

    if work_dir.exists():
        shutil.rmtree(work_dir)
    work_dir.mkdir(parents=True)

    report = Report()
    source_sha = sha256_file(source)
    records: list[dict] = []
    units: list[dict] = []
    dataset_path = None
    dataset_version = None
    dataset_bytes = 0
    packs: list[dict] = []
    pack_zips: list[tuple[dict, Path]] = []

    with zipfile.ZipFile(source) as archive:
        names = set(archive.namelist())
        if COLLECTION_ENTRY not in names:
            print(f"{COLLECTION_ENTRY} is missing from the package", file=sys.stderr)
            return 2
        if MEDIA_MAP_ENTRY not in names:
            print(f"{MEDIA_MAP_ENTRY} is missing from the package", file=sys.stderr)
            return 2
        collection_data = archive.read(COLLECTION_ENTRY)
        media_map_data = archive.read(MEDIA_MAP_ENTRY)
        collection_sha = sha256_bytes(collection_data)
        media_map_sha = sha256_bytes(media_map_data)
        database_path = work_dir / "collection.sqlite"
        database_path.write_bytes(collection_data)

        models, notes, cards, decks = read_collection(database_path)
        report.notes_read = len(notes)
        report.cards_read = len(cards)

        raw_map = json.loads(media_map_data)
        filename_to_entry: dict[str, str] = {}
        for entry, filename in raw_map.items():
            if not isinstance(filename, str) or not filename:
                report.error(f"media map entry {entry!r} is not a filename")
                continue
            if filename in filename_to_entry:
                report.error(f"media map names {filename!r} more than once")
                continue
            if str(entry) not in names:
                report.error(f"media map entry {entry!r} is missing from the archive")
                continue
            filename_to_entry[filename] = str(entry)

        records = build_records(models, notes, filename_to_entry, report)
        report.words_emitted = len(records)
        report.duplicate_words = duplicate_word_report(records)
        detect_unused_media(filename_to_entry, archive, records, report)

        # Demo: the first few words of Book 1, packaged with only their own media.
        demo_rows = records[:DEMO_WORD_COUNT]
        if len(demo_rows) < DEMO_WORD_COUNT:
            report.error(f"the course has only {len(demo_rows)} words; demo needs {DEMO_WORD_COUNT}")
        demo_root = work_dir / "demo"
        demo_media = collect_media(
            archive,
            demo_rows,
            filename_to_entry,
            demo_root / "ui" / "media",
            asset_prefix="ui/media",
            report=report,
            label="demo",
        )
        demo_items = dataset_items(demo_rows, demo_media, report, "demo")
        demo_units = unit_summary(demo_rows)
        demo_payload, demo_version = build_payload(
            demo_items,
            demo_units,
            {
                "package": source.name,
                "package_sha256": source_sha,
                "collection_sha256": collection_sha,
                "media_map_sha256": media_map_sha,
                "demo_of": "Book 1",
            },
        )
        demo_data_path = demo_root / "data" / "words.json"
        demo_data_bytes = write_json(demo_data_path, demo_payload)
        demo_media_files, demo_media_bytes = measure_tree(demo_root / "ui" / "media")
        report.demo = {
            "records": len(demo_items),
            "units": len(demo_units),
            "version": demo_version,
            "data_bytes": demo_data_bytes,
            "media_files": demo_media_files,
            "media_bytes": demo_media_bytes,
            "missing_media": len(demo_rows) - len(demo_items),
        }

        # One Data Pack per book. Distribution is measured, never assumed.
        for book in BOOKS:
            rows = [record for record in records if record["book"] == book]
            if not rows:
                report.error(f"book {book} has no records")
                continue
            meta, zip_target = build_pack(
                book=book,
                rows=rows,
                archive=archive,
                filename_to_entry=filename_to_entry,
                work_root=work_dir,
                report=report,
            )
            if meta is not None and zip_target is not None:
                packs.append(meta)
                pack_zips.append((meta, zip_target))
                units.extend(unit_summary(rows))

    dataset_path = demo_data_path if not report.errors else None
    dataset_version = report.demo["version"] if not report.errors else None
    dataset_bytes = report.demo["data_bytes"] if not report.errors else 0

    if report.errors:
        write_reports(
            report,
            report_json=report_json,
            report_md=report_md,
            source=source,
            source_sha256=source_sha,
            collection_sha256=collection_sha,
            media_map_sha256=media_map_sha,
            media_entry_count=len(raw_map),
            records=records,
            dataset_path=None,
            dataset_version=None,
            dataset_bytes=0,
            out_dir=out_dir,
            packs=packs,
        )
        print(f"conversion aborted with {len(report.errors)} errors", file=sys.stderr)
        for message in report.errors[:20]:
            print(f"  - {message}", file=sys.stderr)
        return 1

    # Promote demo data and media.
    target_media = out_dir / "ui" / "media"
    if target_media.exists():
        shutil.rmtree(target_media)
    target_media.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(demo_root / "ui" / "media"), str(target_media))

    target_data = out_dir / "data"
    target_data.mkdir(parents=True, exist_ok=True)
    promoted_dataset = target_data / "words.json"
    os.replace(demo_data_path, promoted_dataset)
    dataset_path = promoted_dataset
    dataset_bytes = promoted_dataset.stat().st_size

    # Promote all packs only after every one of them validated.
    if packs_out.exists():
        shutil.rmtree(packs_out)
    packs_out.mkdir(parents=True, exist_ok=True)
    for meta, zip_target in pack_zips:
        destination = packs_out / zip_target.name
        shutil.move(str(zip_target), str(destination))
        meta["zip_path"] = str(destination.relative_to(packs_out.parent.parent)).replace("\\", "/")

    write_reports(
        report,
        report_json=report_json,
        report_md=report_md,
        source=source,
        source_sha256=source_sha,
        collection_sha256=collection_sha,
        media_map_sha256=media_map_sha,
        media_entry_count=len(raw_map),
        records=records,
        dataset_path=dataset_path,
        dataset_version=dataset_version,
        dataset_bytes=dataset_bytes,
        out_dir=out_dir,
        packs=packs,
    )

    print(
        f"converted {report.words_emitted} words; demo {len(demo_items)} words + "
        f"{len(packs)} packs; {report.media_copied} media files, "
        f"{report.media_bytes:,} bytes; {len(report.errors)} errors, "
        f"{len(report.warnings)} warnings"
    )
    print(f"demo dataset: {dataset_path} ({dataset_bytes:,} bytes, version {dataset_version})")
    for item in packs:
        print(
            f"  Book {item['book']}: {item['records']} records, "
            f"{item['zip_bytes']:,} bytes zip"
        )
    print(f"report: {report_md}")
    return 0


def default_source() -> Path:
    env = os.environ.get("VOCAB4K_SOURCE")
    if env:
        return Path(env)
    repo = Path(__file__).resolve().parents[3]
    return repo.parent / "DeepDive" / "data" / "4000_Essential_English_WordsImmersion.zip"


def main(argv: list[str] | None = None) -> int:
    repo = Path(__file__).resolve().parents[3]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source",
        default=str(default_source()),
        help="read-only course package (default: $VOCAB4K_SOURCE or the sibling DeepDive data package)",
    )
    parser.add_argument(
        "--out",
        default=str(repo / "extensions" / "vocab4k-ai"),
        help="extension root to write the demo data/ and ui/media/ into",
    )
    parser.add_argument(
        "--packs-out",
        default=str(repo / "dist" / "vocab4k-ai" / "packs"),
        help="directory to write the six Data Pack archives into",
    )
    parser.add_argument(
        "--work-dir",
        default=str(repo / ".tmp" / "convert"),
        help="task scratch directory (never the system temp directory)",
    )
    parser.add_argument(
        "--report-json",
        default=str(repo / "extensions" / "vocab4k-ai" / "build" / "conversion_report.json"),
    )
    parser.add_argument(
        "--report-md",
        default=str(repo / "extensions" / "vocab4k-ai" / "docs" / "CONVERSION_REPORT.md"),
    )
    return convert(parser.parse_args(argv))


if __name__ == "__main__":
    raise SystemExit(main())
