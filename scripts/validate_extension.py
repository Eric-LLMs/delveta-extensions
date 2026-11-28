#!/usr/bin/env python3
"""Validate a Tier 1 extension package against the host's install rules.

This script is self-contained and generic: it knows nothing about any particular
extension and does not import the host application. It mirrors the checks the host
performs at upload time (archive intake + manifest parsing) so a package that passes
here is very likely to install.

Three modes:

    validate_extension.py --project <slug>       one project under extensions/
    validate_extension.py extensions/<slug>      an explicit project directory
    validate_extension.py dist/<slug>/<slug>-<version>.zip

Directory mode validates the files that ``package_extension.py`` would ship: every
file except the standard non-runtime directories (tests, tools, build, .git, ...).

Exit code 0 means no errors. Warnings do not fail the run.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
import zipfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

import extension_projects

# ── host rules (mirrored) ───────────────────────────────────────────────────

ALLOWED_SUFFIXES = frozenset(
    {
        ".html", ".htm", ".css", ".js", ".mjs", ".json", ".jsonl", ".txt", ".md",
        ".csv", ".yaml", ".yml", ".wasm",
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".avif",
        ".mp3", ".wav", ".ogg", ".m4a", ".opus", ".flac",
        ".woff", ".woff2", ".ttf", ".otf",
    }
)
ALLOWED_HOST_PERMISSIONS = frozenset(
    {
        "user.context", "config.read", "config.write", "storage.read", "storage.write",
        "media.read", "ai.chat", "agent.invoke", "external_links", "images.search",
        "ui.host", "datapacks.read", "datapacks.write", "local_data.read",
        "local_data.write",
    }
)
ALLOWED_TOOL_PERMISSIONS = frozenset({"read", "search", "write"})
EXECUTION_TYPES = frozenset(
    {"static_query", "static_lookup", "storage_get", "storage_query", "storage_put",
     "storage_delete"}
)
ALLOWED_SCHEMA_KEYS = frozenset(
    {
        "type", "properties", "items", "required", "enum", "description", "default",
        "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems",
        "format", "additionalProperties", "title",
    }
)
ALLOWED_SCHEMA_TYPES = frozenset(
    {"object", "array", "string", "number", "integer", "boolean", "null"}
)
HOST_API_VERSIONS = frozenset({"1", "1.0", "1.0.0", "^1.0", "^1"})

ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,62}$")
TOOL_ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,39}$")
COLLECTION_RE = re.compile(r"^[a-z][a-z0-9_]{1,39}$")
DATASET_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
SCHEMA_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
DRIVE_RE = re.compile(r"^[A-Za-z]:")

MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
MAX_FILES = 5000
MAX_FILE_BYTES = 256 * 1024 * 1024
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
MAX_COMPRESSION_RATIO = 200
RATIO_FLOOR_BYTES = 256 * 1024
MAX_DEPTH = 12
MAX_PATH_CHARS = 240
MAX_TOOLS = 64
MAX_CONTRIBUTIONS = 16

#: Directories that are source-side only and never belong to a runtime package.
EXCLUDED_DIRS = frozenset(
    {".git", ".hg", ".svn", "tests", "test", "tools", "build", "docs", "__pycache__",
     ".tmp", "node_modules", ".venv", "venv", "dist"}
)
#: Project metadata and the optional build hook: useful in the repository, not runtime.
EXCLUDED_ROOT_FILES = frozenset({"README.md", "CHANGELOG.md", "build.py"})
EXCLUDED_FILES = frozenset({".DS_Store", "Thumbs.db", "grep.exe.stackdump"})

#: Errors a packaging run may override with --force (resource limits only).
FORCEABLE_CODES = frozenset(
    {"limit.archive_bytes", "limit.files", "limit.file_bytes", "limit.total_bytes",
     "limit.ratio"}
)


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
            "errors": [issue.as_dict() for issue in self.errors],
            "warnings": [issue.as_dict() for issue in self.warnings],
            "info": self.info,
        }


# ── path rules ──────────────────────────────────────────────────────────────

def normalize_path(raw: str, report: Report) -> str | None:
    """Mirror the host's entry-name normalization; returns None when refused."""
    if not isinstance(raw, str) or not raw:
        report.error("path.empty", "an entry has no name")
        return None
    name = raw.replace("\\", "/")
    if name.startswith("/") or name.startswith("//"):
        report.error("path.absolute", f"absolute entry path refused: {raw!r}", raw)
        return None
    if DRIVE_RE.match(name):
        report.error("path.drive", f"drive-letter entry path refused: {raw!r}", raw)
        return None
    name = unicodedata.normalize("NFC", name)
    parts = [part for part in name.split("/") if part != ""]
    if not parts:
        report.error("path.empty", f"empty entry path refused: {raw!r}", raw)
        return None
    for part in parts:
        if part in (".", ".."):
            report.error("path.traversal", f"unsafe component {part!r} in {raw!r}", raw)
            return None
        if any(ord(char) < 0x20 or ord(char) == 0x7F for char in part):
            report.error("path.control", f"control character in {raw!r}", raw)
            return None
        if ":" in part:
            report.error("path.colon", f"colon in entry path {raw!r}", raw)
            return None
        if part != part.strip() or part.endswith("."):
            report.error("path.rewrite", f"Windows-rewritable name in {raw!r}", raw)
            return None
    if len(parts) > MAX_DEPTH:
        report.error("limit.depth", f"entry deeper than {MAX_DEPTH}: {raw!r}", raw)
        return None
    normalized = "/".join(parts)
    if len(normalized) > MAX_PATH_CHARS:
        report.error("limit.path_chars", f"entry path longer than {MAX_PATH_CHARS}: {raw!r}", raw)
        return None
    return normalized


def safe_relative(raw: object, label: str, report: Report) -> str | None:
    if not isinstance(raw, str) or not raw:
        report.error("manifest.path", f"{label} must be a non-empty relative path")
        return None
    normalized = normalize_path(raw, report)
    if normalized is None:
        return None
    if normalized.startswith("../") or normalized == "..":
        report.error("manifest.path", f"{label} escapes the package: {raw!r}")
        return None
    return normalized


# ── file enumeration ────────────────────────────────────────────────────────

def runtime_files(extension_dir: Path) -> list[str]:
    """The files a package build would ship, as POSIX paths relative to the root."""
    root = extension_dir.resolve()
    files: list[str] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(root)
        if any(part in EXCLUDED_DIRS for part in relative.parts[:-1]):
            continue
        if len(relative.parts) == 1 and relative.name in EXCLUDED_ROOT_FILES:
            continue
        if relative.name in EXCLUDED_FILES:
            continue
        files.append(relative.as_posix())
    return files


def check_suffix(path: str, report: Report) -> str:
    suffix = PurePosixPath(path).suffix.lower()
    if suffix not in ALLOWED_SUFFIXES:
        report.error("suffix.unsupported", f"entry type {suffix or '<none>'!r} is not allowed", path)
    return suffix


# ── manifest checks ─────────────────────────────────────────────────────────

class _Manifest:
    def __init__(self, raw: object, files: set[str], report: Report) -> None:
        self.raw = raw
        self.files = files
        self.report = report
        self.collections: dict[str, dict] = {}
        self.datasets: dict[str, dict] = {}
        self.tool_ids: set[str] = set()
        self.permissions: frozenset[str] = frozenset()

    def require(self, condition: bool, message: str, code: str = "manifest.invalid") -> bool:
        if not condition:
            self.report.error(code, message)
        return bool(condition)

    def check(self) -> None:
        raw = self.raw
        if not self.require(isinstance(raw, dict), "manifest.json must contain a JSON object"):
            return
        self.require(raw.get("manifest_version") == 1, "unsupported manifest_version")
        self.require(raw.get("runtime_tier", 1) == 1, "runtime_tier must be 1")
        manifest_id = raw.get("id")
        self.require(
            isinstance(manifest_id, str) and bool(ID_RE.match(manifest_id)),
            "manifest id must match ^[a-z0-9][a-z0-9._-]{1,62}$",
        )
        name = raw.get("name")
        self.require(isinstance(name, str) and 0 < len(name) <= 80, "name must be 1..80 chars")
        version = raw.get("version")
        self.require(
            isinstance(version, str) and len(version) <= 40 and bool(VERSION_RE.match(version)),
            "version must be semantic (X.Y.Z) and at most 40 characters",
        )
        host_api = raw.get("host_api_version", "1.0")
        self.require(host_api in HOST_API_VERSIONS, f"unsupported host_api_version: {host_api!r}")
        entry = safe_relative(raw.get("entry"), "entry", self.report)
        if entry is not None:
            self.require(entry in self.files, f"entry is missing from the package: {entry!r}",
                         "manifest.missing_file")

        # `packs/` is created by the host for user-imported Data Packs; a package that
        # ships files there would collide with that namespace.
        reserved = sorted(
            name for name in self.files if name == "packs" or name.startswith("packs/")
        )
        self.require(
            not reserved,
            "package paths under 'packs/' are reserved for user Data Packs: "
            f"{reserved[:3]}",
        )

        permissions_raw = raw.get("permissions", [])
        if not self.require(isinstance(permissions_raw, list), "permissions must be a list"):
            return
        permissions = frozenset(str(value) for value in permissions_raw)
        unknown = permissions - ALLOWED_HOST_PERMISSIONS
        self.require(not unknown, f"unknown host permissions: {sorted(unknown)}")
        self.permissions = permissions

        assets = raw.get("assets") or {}
        if not self.require(isinstance(assets, dict), "assets must be an object"):
            return
        media_root = safe_relative(assets.get("media_root", "ui/media"), "assets.media_root",
                                   self.report)
        if media_root is not None and not any(
            path.startswith(media_root + "/") for path in self.files
        ):
            self.report.warn("manifest.media_root", f"assets.media_root has no files: {media_root!r}")

        resources = raw.get("resources") or {}
        if self.require(isinstance(resources, dict), "resources must be an object"):
            self.require(resources.get("data_root", "data") == "data",
                         "resources.data_root must be 'data'")

        configuration = raw.get("configuration") or {}
        if self.require(isinstance(configuration, dict), "configuration must be an object"):
            if configuration:
                schema = configuration.get("schema")
                if self.require(isinstance(schema, dict), "configuration.schema must be an object"):
                    self._schema(schema, "configuration.schema")
                    self.require(schema.get("type") == "object",
                                 "configuration.schema must describe an object")
                self.require(
                    isinstance(configuration.get("defaults") or {}, dict),
                    "configuration.defaults must be an object",
                )

        data_schema = raw.get("data_schema") or {}
        if self.require(isinstance(data_schema, dict), "data_schema must be an object"):
            self.collections = self._collections(data_schema.get("collections") or {})

        self.datasets = self._datasets(raw.get("datasets"))
        self._tools(raw.get("agent_tools"))
        for index, item in enumerate(raw.get("tool_entries") or []):
            if not self.require(isinstance(item, dict), f"tool_entries[{index}] must be an object"):
                continue
            tool_id = item.get("tool_id")
            self.require(
                isinstance(tool_id, str) and tool_id in self.tool_ids,
                f"tool_entries[{index}] references an undeclared tool: {tool_id!r}",
            )
        self._contributions(raw.get("contributions"))

    def _contributions(self, raw: object) -> None:
        if raw is None:
            return
        if not self.require(isinstance(raw, dict), "contributions must be an object"):
            return
        tools = raw.get("tools", [])
        if not self.require(isinstance(tools, list), "contributions.tools must be a list"):
            return
        self.require(len(tools) <= MAX_CONTRIBUTIONS,
                     f"at most {MAX_CONTRIBUTIONS} contributed tools")
        for index, item in enumerate(tools):
            label = f"contributions.tools[{index}]"
            if not self.require(isinstance(item, dict), f"{label} must be an object"):
                continue
            tool_id = item.get("id")
            self.require(
                isinstance(tool_id, str) and bool(TOOL_ID_RE.match(tool_id)),
                f"{label} has an invalid id",
            )
            display = item.get("label") or tool_id
            self.require(isinstance(display, str) and 0 < len(display) <= 80,
                         f"{label} has an invalid label")
            entry = safe_relative(item.get("entry", ""), f"{label}.entry", self.report)
            if entry is not None:
                self.require(entry in self.files, f"{label}.entry is missing: {entry!r}",
                             "manifest.missing_file")
            icon = item.get("icon")
            if icon is not None:
                icon_path = safe_relative(icon, f"{label}.icon", self.report)
                if icon_path is not None:
                    self.require(icon_path in self.files,
                                 f"{label}.icon is missing: {icon_path!r}",
                                 "manifest.missing_file")

    def _collections(self, raw: object) -> dict[str, dict]:
        if not self.require(isinstance(raw, dict), "data_schema.collections must be an object"):
            return {}
        collections: dict[str, dict] = {}
        for name, spec in raw.items():
            if not self.require(
                isinstance(name, str) and bool(COLLECTION_RE.match(name)),
                f"invalid collection name: {name!r}",
            ):
                continue
            if not self.require(isinstance(spec, dict), f"collection {name!r} must be an object"):
                continue
            fields = spec.get("fields")
            if not self.require(
                isinstance(fields, dict) and bool(fields), f"collection {name!r} needs fields"
            ):
                continue
            primary = spec.get("primary_key")
            self.require(
                isinstance(primary, str) and primary in fields,
                f"collection {name!r} primary_key must name a declared field",
            )
            for field_name, field_spec in fields.items():
                self.require(
                    isinstance(field_name, str) and bool(COLLECTION_RE.match(field_name)),
                    f"collection {name!r} has an invalid field name: {field_name!r}",
                )
                self.require(
                    isinstance(field_spec, dict)
                    and field_spec.get("type") in ALLOWED_SCHEMA_TYPES
                    and field_spec.get("type") != "null",
                    f"collection {name!r} field {field_name!r} has an invalid type",
                )
            indexes = spec.get("indexes", [])
            self.require(isinstance(indexes, list), f"collection {name!r} indexes must be a list")
            for index in indexes if isinstance(indexes, list) else []:
                ok = (
                    isinstance(index, list) and bool(index)
                    and all(isinstance(item, str) and item in fields for item in index)
                )
                self.require(ok, f"collection {name!r} has an index over undeclared fields")
            collections[name] = spec
        return collections

    def _tools(self, raw: object) -> None:
        if raw is None:
            return
        if not self.require(isinstance(raw, list), "agent_tools must be a list"):
            return
        self.require(len(raw) <= MAX_TOOLS, f"at most {MAX_TOOLS} agent tools")
        seen: set[str] = set()
        for index, item in enumerate(raw):
            label = f"agent_tools[{index}]"
            if not self.require(isinstance(item, dict), f"{label} must be an object"):
                continue
            tool_id = item.get("tool_id")
            if not self.require(
                isinstance(tool_id, str) and bool(TOOL_ID_RE.match(tool_id)),
                f"{label} has an invalid tool_id",
            ):
                continue
            self.require(tool_id not in seen, f"duplicate tool_id: {tool_id!r}")
            seen.add(tool_id)
            self.tool_ids.add(tool_id)
            display = item.get("name") or tool_id
            self.require(
                isinstance(display, str) and 0 < len(display) <= 80,
                f"{label}.name must be 1..80 chars",
            )
            description = item.get("description")
            self.require(
                isinstance(description, str) and 0 < len(description) <= 1024,
                f"{label}.description must be 1..1024 chars",
            )
            schema = item.get("input_schema")
            if self.require(isinstance(schema, dict), f"{label}.input_schema must be an object"):
                self._schema(schema, f"{label}.input_schema")
                self.require(
                    schema.get("type") == "object",
                    f"{label}.input_schema must describe an object",
                )
                self.require(
                    schema.get("additionalProperties") is False,
                    f"{label}.input_schema.additionalProperties must be false",
                )
            # The host validates output_schema unconditionally, so it is required.
            self._schema(item.get("output_schema"), f"{label}.output_schema")
            tool_permissions = item.get("permissions", [])
            if not self.require(
                isinstance(tool_permissions, list)
                and all(isinstance(value, str) for value in tool_permissions),
                f"{label}.permissions must be a list of strings",
            ):
                tool_permissions = []
            unknown = set(tool_permissions) - ALLOWED_TOOL_PERMISSIONS
            self.require(not unknown, f"{label} has unknown tool permissions: {sorted(unknown)}")
            self.require(
                isinstance(item.get("destructive", False), bool),
                f"{label}.destructive must be a boolean",
            )
            timeout = item.get("timeout_ms", 5000)
            self.require(
                isinstance(timeout, int) and not isinstance(timeout, bool) and 100 <= timeout <= 30000,
                f"{label}.timeout_ms must be 100..30000",
            )
            self._execution(item.get("execution"), label, tool_permissions)

    def _schema(self, node: object, path: str, depth: int = 0) -> None:
        if not self.require(isinstance(node, dict), f"{path} must be a JSON object"):
            return
        if not self.require(depth <= 6, f"{path} is nested too deeply"):
            return
        unknown = set(node) - ALLOWED_SCHEMA_KEYS
        self.require(not unknown, f"{path} uses unsupported keywords: {sorted(unknown)}")
        schema_type = node.get("type")
        if schema_type is not None:
            types = schema_type if isinstance(schema_type, list) else [schema_type]
            for item in types:
                self.require(item in ALLOWED_SCHEMA_TYPES, f"{path} has unsupported type {item!r}")
        properties = node.get("properties")
        if properties is not None and self.require(
            isinstance(properties, dict), f"{path}.properties must be an object"
        ):
            for key, child in properties.items():
                self.require(
                    isinstance(key, str) and bool(SCHEMA_NAME_RE.match(key)),
                    f"{path}.properties has an invalid name: {key!r}",
                )
                self._schema(child, f"{path}.properties.{key}", depth + 1)
        items = node.get("items")
        if items is not None:
            self._schema(items, f"{path}.items", depth + 1)
        required = node.get("required")
        if required is not None:
            self.require(
                isinstance(required, list) and all(isinstance(item, str) for item in required),
                f"{path}.required must be a list of strings",
            )
        additional = node.get("additionalProperties")
        if additional is not None:
            self.require(
                isinstance(additional, (bool, dict)),
                f"{path}.additionalProperties is invalid",
            )
            if isinstance(additional, dict):
                self._schema(additional, f"{path}.additionalProperties", depth + 1)

    def _datasets(self, raw: object) -> dict[str, dict]:
        """Mirror the host's dataset declaration rules.

        A declaration is structure only: primary key, queryable fields, an optional
        packaged default under ``data/`` and whether user Data Packs may be mounted.
        """
        if raw is None:
            return {}
        if not self.require(isinstance(raw, dict), "datasets must be an object"):
            return {}
        self.require(len(raw) <= 16, "an extension may declare at most 16 datasets")
        datasets: dict[str, dict] = {}
        for name, spec in raw.items():
            if not self.require(
                isinstance(name, str) and bool(DATASET_RE.match(name)),
                f"invalid dataset name: {name!r}",
            ):
                continue
            if not self.require(isinstance(spec, dict), f"dataset {name!r} must be an object"):
                continue
            schema_version = spec.get("schema_version")
            if not self.require(
                isinstance(schema_version, int) and not isinstance(schema_version, bool)
                and 1 <= schema_version <= 1000,
                f"dataset {name!r} schema_version must be an integer between 1 and 1000",
            ):
                continue
            fields = spec.get("fields")
            if not self.require(
                isinstance(fields, dict) and bool(fields), f"dataset {name!r} needs fields"
            ):
                continue
            for field_name, field_spec in fields.items():
                self.require(
                    isinstance(field_name, str) and bool(COLLECTION_RE.match(field_name)),
                    f"dataset {name!r} has an invalid field name: {field_name!r}",
                )
                self.require(
                    isinstance(field_spec, dict)
                    and field_spec.get("type") in ALLOWED_SCHEMA_TYPES
                    and field_spec.get("type") != "null",
                    f"dataset {name!r} field {field_name!r} has an invalid type",
                )
            primary_key = spec.get("primary_key")
            self.require(
                isinstance(primary_key, str) and primary_key in fields,
                f"dataset {name!r} primary_key must name a declared field",
            )
            default = spec.get("default")
            if default is not None:
                default = safe_relative(default, f"dataset {name!r} default", self.report)
                if default is not None:
                    self.require(
                        default.startswith("data/"),
                        f"dataset {name!r} default must live under data/",
                    )
                    self.require(
                        default.endswith((".json", ".jsonl", ".csv")),
                        f"dataset {name!r} default has an unsupported suffix",
                    )
                    self.require(
                        default in self.files,
                        f"dataset {name!r} default is missing: {default!r}",
                        "manifest.missing_file",
                    )
            packs_raw = spec.get("packs") or {}
            if not self.require(isinstance(packs_raw, dict),
                                f"dataset {name!r} packs must be an object"):
                continue
            packs_enabled = packs_raw.get("enabled", False)
            self.require(isinstance(packs_enabled, bool),
                         f"dataset {name!r} packs.enabled must be a boolean")
            versions = packs_raw.get("schema_versions")
            if versions is None:
                versions = [schema_version] if packs_enabled else []
            self.require(
                isinstance(versions, list)
                and all(
                    isinstance(item, int) and not isinstance(item, bool) and 1 <= item <= 1000
                    for item in versions
                ),
                f"dataset {name!r} packs.schema_versions must be a list of integers",
            )
            if packs_enabled:
                self.require(bool(versions),
                             f"dataset {name!r} packs.enabled needs at least one schema version")
            datasets[name] = {
                "schema_version": schema_version,
                "primary_key": primary_key,
                "fields": fields,
                "default": default,
                "packs": {"enabled": bool(packs_enabled), "schema_versions": versions},
            }
        return datasets

    def _execution(self, raw: object, label: str, tool_permissions: list[str]) -> None:
        if not self.require(isinstance(raw, dict), f"{label}.execution must be an object"):
            return
        kind = raw.get("type")
        if not self.require(kind in EXECUTION_TYPES, f"{label} has unsupported executor {kind!r}"):
            return
        if kind in ("static_query", "static_lookup"):
            dataset = raw.get("dataset")
            if not self.require(
                isinstance(dataset, str) and bool(DATASET_RE.match(dataset)),
                f"{label} declares an invalid dataset",
            ):
                return
            declared = self.datasets.get(dataset)
            if self.datasets:
                self.require(
                    declared is not None,
                    f"{label} references an undeclared dataset: {dataset!r}",
                )
                if declared is None:
                    return
            if declared is None:
                present = [
                    f"data/{dataset}{suffix}" for suffix in (".json", ".jsonl", ".csv")
                    if f"data/{dataset}{suffix}" in self.files
                ]
                if not self.require(
                    present,
                    f"{label} dataset is missing from the package: {dataset!r}",
                    "manifest.missing_file",
                ):
                    return
            elif declared["packs"]["enabled"]:
                self.require(
                    "datapacks.read" in self.permissions,
                    f"{label} requires datapacks.read because dataset {dataset!r} "
                    "accepts user-imported packs",
                )
            fields = raw.get("fields")
            if fields is not None:
                self.require(
                    isinstance(fields, list) and all(isinstance(item, str) for item in fields),
                    f"{label} fields must be a list of names",
                )
            match = raw.get("match")
            if match is not None:
                self.require(
                    isinstance(match, list) and bool(match)
                    and all(isinstance(item, str) for item in match),
                    f"{label} match must be a non-empty list of names",
                )
            if kind == "static_lookup":
                self.require(
                    isinstance(raw.get("key_field"), str) and bool(raw.get("key_field")),
                    f"{label} static_lookup needs key_field",
                )
            return
        collection = raw.get("collection")
        if not self.require(
            isinstance(collection, str) and collection in self.collections,
            f"{label} references an undeclared collection",
        ):
            return
        if not self.require("storage.read" in self.permissions, f"{label} requires storage.read"):
            return
        if kind in ("storage_put", "storage_delete"):
            self.require("write" in tool_permissions,
                         f"{label} must declare the write permission")
            self.require("storage.write" in self.permissions, f"{label} requires storage.write")
        else:
            self.require("read" in tool_permissions or "search" in tool_permissions,
                         f"{label} must declare read or search")


def _load_json_dataset(root: Path, relative: str, report: Report) -> list[dict] | None:
    path = root / relative
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        report.error("dataset.unreadable", f"dataset is not valid JSON: {exc}", relative)
        return None
    rows = payload.get("items") if isinstance(payload, dict) else payload
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        report.error("dataset.shape", "dataset must be a list of objects (or {items: [...]})", relative)
        return None
    if not rows:
        report.warn("dataset.empty", "dataset has no rows", relative)
    return rows


# ── validation entry points ─────────────────────────────────────────────────

def validate_directory(extension_dir: Path) -> Report:
    report = Report()
    root = extension_dir.resolve()
    if not root.is_dir():
        report.error("root.missing", f"not a directory: {str(extension_dir)!r}")
        return report
    files = runtime_files(root)
    if "manifest.json" not in files:
        report.error("manifest.missing", "the package root carries no manifest.json")
        report.info = {"root": str(root), "files": len(files), "total_bytes": 0}
        return report

    total = 0
    seen: set[str] = set()
    for relative in files:
        normalized = normalize_path(relative, report)
        if normalized is None:
            continue
        key = normalized.casefold()
        if key in seen:
            report.error("path.duplicate", f"duplicate entry path: {normalized!r}", normalized)
            continue
        seen.add(key)
        check_suffix(normalized, report)
        size = (root / normalized).stat().st_size
        total += size
        if size > MAX_FILE_BYTES:
            report.error("limit.file_bytes", f"entry exceeds {MAX_FILE_BYTES} bytes", normalized)

    if len(files) > MAX_FILES:
        report.error("limit.files", f"package declares more than {MAX_FILES} entries "
                                    f"({len(files)})")
    if total > MAX_TOTAL_BYTES:
        report.error("limit.total_bytes", f"package expands beyond {MAX_TOTAL_BYTES} bytes")

    try:
        raw = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        report.error("manifest.unreadable", f"manifest.json is not valid JSON: {exc}")
        report.info = {"root": str(root), "files": len(files), "total_bytes": total}
        return report

    manifest = _Manifest(raw, seen, report)
    manifest.check()

    # Dataset content checks for static tools (the host only checks existence).
    defaults = {
        name: spec["default"] for name, spec in manifest.datasets.items() if spec["default"]
    }
    agent_tools = raw.get("agent_tools") if isinstance(raw, dict) else None
    if isinstance(agent_tools, list):
        for tool in agent_tools:
            if not isinstance(tool, dict):
                continue
            execution = tool.get("execution")
            if not isinstance(execution, dict):
                continue
            if execution.get("type") not in ("static_query", "static_lookup"):
                continue
            dataset = execution.get("dataset")
            if not isinstance(dataset, str):
                continue
            relative = defaults.get(dataset)
            if relative is None:
                relative = next(
                    (f"data/{dataset}{suffix}" for suffix in (".json", ".jsonl", ".csv")
                     if f"data/{dataset}{suffix}" in seen),
                    None,
                )
            if relative is None or not relative.endswith(".json"):
                continue
            rows = _load_json_dataset(root, relative, report)
            if not rows:
                continue
            fields = execution.get("fields")
            if isinstance(fields, list):
                # Names starting with "_" are host annotations (_dataset_id/_origin).
                missing = [
                    name for name in fields
                    if not name.startswith("_") and name not in rows[0]
                ]
                if missing:
                    report.warn("dataset.missing_fields",
                                f"{tool.get('tool_id')}: fields not in the first row: {missing}",
                                relative)
            key_field = execution.get("key_field")
            if isinstance(key_field, str) and key_field not in rows[0]:
                report.warn("dataset.missing_key",
                            f"{tool.get('tool_id')}: key_field {key_field!r} is not in the rows",
                            relative)

    report.info = {
        "root": str(root),
        "files": len(files),
        "total_bytes": total,
        "manifest_id": raw.get("id") if isinstance(raw, dict) else None,
        "version": raw.get("version") if isinstance(raw, dict) else None,
        "tools": len(agent_tools) if isinstance(agent_tools, list) else 0,
        "collections": sorted(manifest.collections),
        "datasets": sorted(manifest.datasets),
    }
    return report


def validate_zip(path: Path) -> Report:
    report = Report()
    try:
        body_size = path.stat().st_size
    except OSError as exc:
        report.error("archive.missing", f"cannot read archive: {exc}")
        return report
    if body_size > MAX_ARCHIVE_BYTES:
        report.error("limit.archive_bytes", f"archive exceeds {MAX_ARCHIVE_BYTES} bytes")
    try:
        archive = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as exc:
        report.error("archive.unreadable", f"not a readable ZIP archive: {exc}")
        return report

    files: set[str] = set()
    total = 0
    total_compressed = 0
    manifest_bytes: bytes | None = None
    with archive:
        infos = archive.infolist()
        if not infos:
            report.error("archive.empty", "the archive declares no entries")
        if len(infos) > MAX_FILES:
            report.error("limit.files", f"archive declares more than {MAX_FILES} entries "
                                        f"({len(infos)})")
        seen: set[str] = set()
        for info in infos:
            if info.flag_bits & 0x1:
                report.error("archive.encrypted", f"encrypted entry refused: {info.filename!r}")
                continue
            normalized = normalize_path(info.filename, report)
            if normalized is None:
                continue
            mode = (info.external_attr >> 16) & 0xFFFF if info.create_system == 3 else 0
            kind = mode & 0o170000
            if kind == 0o120000:
                report.error("archive.symlink", f"symlink entry refused: {info.filename!r}")
            elif kind not in (0, 0o100000, 0o040000):
                report.error("archive.special", f"special entry refused: {info.filename!r}")
            key = normalized.casefold()
            if key in seen:
                report.error("path.duplicate", f"duplicate entry path: {normalized!r}", normalized)
                continue
            seen.add(key)
            if info.is_dir():
                continue
            check_suffix(normalized, report)
            if info.file_size > MAX_FILE_BYTES:
                report.error("limit.file_bytes", f"entry exceeds {MAX_FILE_BYTES} bytes", normalized)
            if info.file_size and info.compress_size == 0:
                report.error("archive.size", f"entry declares no compressed size: {normalized!r}")
            if (info.file_size > RATIO_FLOOR_BYTES
                    and info.file_size / max(info.compress_size, 1) > MAX_COMPRESSION_RATIO):
                report.error("limit.ratio", f"entry exceeds the compression ratio: {normalized!r}",
                             normalized)
            total += info.file_size
            total_compressed += info.compress_size
            if total > MAX_TOTAL_BYTES:
                report.error("limit.total_bytes", f"archive expands beyond {MAX_TOTAL_BYTES} bytes")
                break
            files.add(normalized)

        if "manifest.json" in files:
            manifest_bytes = archive.read("manifest.json")

    if total > RATIO_FLOOR_BYTES and total / max(total_compressed, 1) > MAX_COMPRESSION_RATIO:
        report.error("limit.ratio", "the archive exceeds the total compression ratio")

    if "manifest.json" not in files or manifest_bytes is None:
        report.error("manifest.missing", "the package must carry manifest.json at its root")
        report.info = {"archive": str(path), "archive_bytes": body_size, "files": len(files)}
        return report
    try:
        raw = json.loads(manifest_bytes)
    except ValueError as exc:
        report.error("manifest.unreadable", f"manifest.json is not valid JSON: {exc}")
        report.info = {"archive": str(path), "archive_bytes": body_size, "files": len(files)}
        return report

    manifest = _Manifest(raw, files, report)
    manifest.check()
    report.info = {
        "archive": str(path),
        "archive_bytes": body_size,
        "files": len(files),
        "total_bytes": total,
        "manifest_id": raw.get("id") if isinstance(raw, dict) else None,
        "version": raw.get("version") if isinstance(raw, dict) else None,
        "tools": len(raw.get("agent_tools") or []) if isinstance(raw, dict) else 0,
        "collections": sorted(manifest.collections),
        "datasets": sorted(manifest.datasets),
    }
    return report


# ── CLI ─────────────────────────────────────────────────────────────────────

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", help="extension directory or package ZIP")
    parser.add_argument("--project", help="project slug under extensions/")
    parser.add_argument("--all", action="store_true",
                        help="validate every discovered project (explicit batch only)")
    parser.add_argument("--root", help="repository root (default: this repository)")
    parser.add_argument("--json", dest="json_path", help="write the report as JSON")
    args = parser.parse_args(argv)

    selected = sum(value is not None for value in (args.path, args.project)) + int(args.all)
    if selected > 1:
        parser.error("choose exactly one of: a path, --project <slug>, --all")
    if selected == 0:
        root = extension_projects.repository_root(args.root)
        slugs = extension_projects.available_slugs(root)
        parser.error(
            "no project selected. Pass --project <slug>, --all, or a path. "
            + ("Available projects: " + ", ".join(slugs) if slugs
               else f"No projects found under {extension_projects.projects_root(root)}")
        )

    root = extension_projects.repository_root(args.root)
    if args.all:
        return _validate_all(root, args.json_path)

    if args.project:
        try:
            project = extension_projects.resolve(args.project, root)
        except extension_projects.ProjectSelectionError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        target = project.path
    else:
        target = Path(args.path)

    report = _validate_target(target)
    return _emit(report, args.json_path, target)


def _validate_target(target: Path):
    if target.suffix.lower() == ".zip":
        return validate_zip(target)
    return validate_directory(target)


def _emit(report: Report, json_path: str | None, target: Path) -> int:
    payload = report.as_dict()
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    if json_path:
        Path(json_path).write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    if report.errors:
        print(f"FAILED: {len(report.errors)} error(s), {len(report.warnings)} warning(s)",
              file=sys.stderr)
        return 1
    print(f"OK: {len(report.warnings)} warning(s)", file=sys.stderr)
    return 0


def _validate_all(root: Path, json_path: str | None) -> int:
    found = extension_projects.discover(root)
    if not found:
        print(f"No extension projects found under {extension_projects.projects_root(root)}",
              file=sys.stderr)
        return 2

    results = []
    failures = 0
    for project in found:
        if project.error is not None:
            failures += 1
            results.append({"project": project.slug, "ok": False,
                            "errors": [{"code": "project.invalid",
                                        "message": project.error}]})
            print(f"FAILED {project.slug}: {project.error}", file=sys.stderr)
            continue
        report = validate_directory(project.path)
        failures += 0 if report.ok else 1
        results.append({"project": project.slug, "manifest_id": project.runtime_id,
                        **report.as_dict()})
        status = "OK" if report.ok else "FAILED"
        print(f"{status:6} {project.slug}: {len(report.errors)} error(s), "
              f"{len(report.warnings)} warning(s)", file=sys.stderr)

    if json_path:
        Path(json_path).write_text(
            json.dumps({"root": str(root), "projects": results}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
