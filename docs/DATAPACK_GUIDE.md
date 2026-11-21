# Data Pack Guide

A **Data Pack** is user-imported dataset content owned by one extension install. It is
not an extension install: the extension package carries the code, UI and a small default
dataset; a Data Pack carries one dataset instance plus its media and is mounted into a
dataset the package already declared.

The host never executes a Data Pack and never opens it in a frame. The same declarative
executors that read the packaged default also read every imported pack, so the Agent can
query imported content while the extension UI is closed.

```text
<extension_root>/<owner_uuid>/<extension_id>/<version>/        package and default data
<extension_root>/<owner_uuid>/<extension_id>/packs/<pack_id>/  one imported pack
```

`packs/` is reserved: a package that ships files under it is refused at install.

## 1. Declaring datasets in `manifest.json`

A dataset is declared once; the package may provide a default and enable user packs.

```json
{
  "id": "my-extension",
  "permissions": ["datapacks.read", "datapacks.write"],
  "datasets": {
    "items": {
      "schema_version": 1,
      "primary_key": "uid",
      "fields": {
        "uid": { "type": "string" },
        "title": { "type": "string" },
        "group": { "type": "string" },
        "rank": { "type": "integer" }
      },
      "default": "data/items.json",
      "packs": { "enabled": true, "schema_versions": [1] }
    }
  },
  "agent_tools": [
    {
      "tool_id": "search_items",
      "description": "Search the declared dataset.",
      "input_schema": {
        "type": "object",
        "properties": { "query": { "type": "string" } },
        "additionalProperties": false
      },
      "output_schema": { "type": "object" },
      "execution": { "type": "static_query", "dataset": "items", "match": ["title"] },
      "permissions": ["search"]
    }
  ]
}
```

Rules:

- at most 16 datasets; dataset names match `^[a-z0-9][a-z0-9_-]{0,63}$`;
- `schema_version` is an integer from 1 to 1000;
- `fields` is non-empty and every field has an allowed JSON type; field names match
  `^[a-z][a-z0-9_]{1,39}$`; `primary_key` must name one of them;
- `default` is optional and must sit under `data/` with a `.json`, `.jsonl` or `.csv`
  suffix; when omitted the dataset is packs-only;
- `packs.enabled: true` requires `datapacks.read` and at least one accepted
  `schema_versions` entry (defaults to `[schema_version]`);
- once a package declares datasets, every `static_query` / `static_lookup` tool must name
  one of them. A package without `datasets` keeps the legacy implicit
  `data/<name>.{json,jsonl,csv}` convention, which has no packs.

Permission rules:

| Permission | Needed for |
| --- | --- |
| `datapacks.read` | listing packs, mounting packs in executors |
| `datapacks.write` | importing and deleting packs |

Installing grants nothing; enabling requires every declared permission.

## 2. The pack archive

A pack is a ZIP with `datapack.json` at the root and nothing else at the root:

```text
datapack.json
data/items.json      the dataset
media/…              images, audio, or other declared media (optional)
```

### `datapack.json`

```json
{
  "datapack_version": 1,
  "dataset": "items",
  "dataset_id": "items-core-a",
  "title": "Core set A",
  "version": "1.0.0",
  "schema_version": 1,
  "format": "json",
  "data_file": "data/items.json",
  "record_count": 1200,
  "media_root": "media",
  "files": [
    { "path": "data/items.json", "bytes": 481223, "sha256": "…" },
    { "path": "media/0001.webp", "bytes": 18220, "sha256": "…" }
  ]
}
```

| Field | Rules |
| --- | --- |
| `datapack_version` | must be `1` |
| `dataset` | a dataset declared by the installed package |
| `dataset_id` | `^[a-z0-9][a-z0-9_-]{0,63}$`; the **stable logical identity** of this data |
| `title` | 1–200 characters, shown in the manager |
| `version` | 1–64 characters; the content version, independent of `dataset_id` |
| `schema_version` | integer 1–1000; must be accepted by the dataset declaration |
| `format` | `json` (`{"items": [...]}` or a bare array), `jsonl`, or `csv` |
| `data_file` | safe relative path whose suffix matches `format` |
| `record_count` | must equal the number of records in `data_file` |
| `media_root` | optional safe relative directory that contains at least one listed file |
| `files` | complete list of every archive entry except `datapack.json`; each entry carries `path`, `bytes` and lowercase `sha256` |

`dataset_id`, not the host-generated `pack_id`, is the identity that survives a
re-import: it is what progress rows use and what the merge order keys on.

### Integrity and safety

A pack passes the same intake as an extension package — path normalization and traversal
refusal, suffix allowlist, entry count, per-file and total size, compression ratio,
symlink/encryption/duplicate refusal — with **Data Pack limits that are separate from
install-package limits**:

| Setting | Default |
| --- | --- |
| `extension_datapack_max_archive_bytes` | 256 MiB |
| `extension_datapack_max_files` | 5000 |
| `extension_datapack_max_file_bytes` | 64 MiB |
| `extension_datapack_max_total_bytes` | 512 MiB |
| `extension_datapack_max_compression_ratio` | 200 |
| `extension_datapack_max_data_bytes` | 64 MiB |

The HTTP layer streams the upload to a temporary file, then the host stages the archive,
re-reads every listed file and verifies its declared size and SHA-256, and loads
`data_file` to verify the format, the record count and the presence of the declared
`primary_key` on every record. Only then is the pack swapped into `packs/<pack_id>/`; a
database failure restores the previous directory.

## 3. Import semantics

`POST /api/extensions/{id}/datapacks` (multipart `file`) requires the extension to be
enabled and `datapacks.write` to be granted. The owner comes from the token and the
extension id from the path; a client-supplied owner is never read.

The unique key is `(owner, extension_id, dataset_id)`:

| Situation | Result |
| --- | --- |
| first import of a `dataset_id` | new host-generated `pack_id`, `duplicate: false`, `replaced: false` |
| same bytes imported again | no write; the existing row is returned with `duplicate: true` |
| same `dataset_id`, different bytes | files and row replaced in place; `pack_id` is kept, `replaced: true` |

Keeping the `pack_id` means media URLs and stored references remain valid across a
re-import. Progress storage is keyed by `dataset_id` plus record id, so replacing or
deleting pack files never deletes learning or review history; importing the same
`dataset_id` relinks it.

Response:

```json
{
  "pack_id": "…",
  "dataset": "items",
  "dataset_id": "items-core-a",
  "title": "Core set A",
  "version": "1.0.0",
  "schema_version": 1,
  "format": "json",
  "record_count": 1200,
  "media_root": "media",
  "archive_hash": "…",
  "size_bytes": 902144,
  "imported_at": "…",
  "duplicate": false,
  "replaced": false
}
```

`GET /api/extensions/{id}/datapacks` lists packs for the caller (requires
`datapacks.read`). `DELETE /api/extensions/{id}/datapacks/{pack_id}` removes one pack's
row and files (requires `datapacks.write`); other packs and all storage rows stay.

## 4. Merge order and de-duplication

A `static_query` / `static_lookup` tool over a dataset reads:

1. the packaged default (`_origin: "package"`, `_dataset_id: "package:default"`), when
   the declaration has one;
2. then every imported pack for that dataset, ordered by `(imported_at, pack_id)`
   (`_origin: "pack"`, `_dataset_id` is the pack's `dataset_id`).

When the dataset declares a `primary_key`, the first row carrying a given key wins and
later duplicates are dropped. Package rows therefore override a pack row with the same
key. Rows from declared datasets carry the two annotation fields so an extension or the
Agent can tell where a record came from. Packages without a `datasets` declaration keep
their previous row shape exactly.

Deleting a pack removes its rows from the next query. Disabling an extension keeps its
packs; updating the extension leaves `packs/` untouched; uninstalling removes pack rows
and files but retains Extension Storage.

## 5. Pack media URLs

Pack files are served by the same asset route as package files, with the pack path as
the relative path:

```text
GET /api/extensions/{id}/assets/packs/<pack_id>/media/0001.mp3?t=<token>
```

- a path-bound token is signed through `POST /api/extensions/{id}/assets/sign` with
  `packs/<pack_id>/…`;
- inside the frame, a relative `packs/<pack_id>/…` request is covered by the entry
  document's wildcard token and proxied through the `ext://` origin, exactly like
  packaged CSS and media;
- the route verifies that the pack row belongs to the token's user and extension before
  resolving the path; traversal outside the pack directory is refused;
- `GET` with `Range` returns `206` with `Content-Range`, so audio seeks without
  downloading the whole file.

## 6. Frame SDK

```js
const pack = await delveta.datapacks.import(fileInput.files[0], {
  transferId: "core-a",
  onProgress: (event) => {
    // event.phase: "upload" | "validating" | "done"
    showPhase(event.phase);
  },
});

const listing = await delveta.datapacks.list();
await delveta.datapacks.remove(pack.pack_id);
```

| Member | Description |
| --- | --- |
| `delveta.datapacks.list()` | `{extension_id, datapacks: [...]}` |
| `delveta.datapacks.import(file, {transferId, onProgress, signal, timeoutMs})` | sends the `File` over the bridge (structured clone, no base64) and resolves with the import response |
| `delveta.datapacks.cancel(transferId)` | asks the host to stop waiting for this transfer |
| `delveta.datapacks.remove(packId)` | deletes one pack row and its files |
| `delveta.on(event, fn)` | generic host → frame event subscription; returns an unsubscribe function |

### Progress and cancellation — what the host actually guarantees

Progress events carry `{transfer_id, phase, loaded, total}`. The renderer emits:

- `phase: "upload"` only when the browser reports upload progress;
- `phase: "validating"` when the whole body has been sent;
- `phase: "done"` after the host accepts the pack.

In the Electron renderer, upload progress events are not a dependable signal. Do not
build a byte-accurate progress bar or show a percentage; show the phase, or use an
indeterminate indicator.

`delveta.datapacks.cancel(transferId)` aborts the client's request and resolves the
import with `CANCELLED` when the abort happens before the response. The host receives
the whole upload before it begins validation, and the API has no mid-import cancel
endpoint. Therefore cancellation **cannot guarantee** that the server-side import is
stopped, and it never removes a pack that was already committed. After cancelling, list
the packs and report the actual state rather than assuming nothing was imported.

The import call has a 10-minute budget. `signal` (an `AbortSignal`) triggers the same
client-side cancel.

Bridge error codes for this surface: `INVALID_FILE`, `INVALID_PACK_ID`, `TRANSFER_BUSY`,
`CANCELLED`, `NETWORK_ERROR`, plus HTTP-shaped codes such as `HTTP_403`, `HTTP_409`,
`HTTP_413`, `HTTP_422`.

## 7. Building a pack in this repository

A Data Pack belongs to one project. It is built and validated by that project, written
under that project's output directory, and never included in the install ZIP:

```text
dist/<project-slug>/
  <project-slug>-<version>.zip     install package
  packs/<pack-name>.zip            Data Packs built by the project
```

A project may implement its own pack builder. Two generic helpers are available for
projects that use the standard archive format; they know nothing about a particular
dataset:

```bash
# validate a staged directory
python scripts/validate_datapack.py --dir .tmp/packs/items-core-a --primary-key uid

# generate datapack.json when absent, compute file sizes and SHA-256, zip, re-validate
python scripts/package_datapack.py .tmp/packs/items-core-a \
  --out dist/my-extension/packs/items-core-a.zip \
  --dataset items --dataset-id items-core-a --title "Core set A" \
  --data-file data/items.json --media-root media --primary-key uid

# validate a distributed archive
python scripts/validate_datapack.py dist/my-extension/packs/items-core-a.zip \
  --primary-key uid
```

The helpers:

1. normalize records into the declared format and compute the record count;
2. map media files to the paths the records reference;
3. compute `bytes` and `sha256` for every entry and write the complete `files` list;
4. zip with `datapack.json` at the root, with fixed timestamps and sorted entries;
5. validate the result against the dataset declaration (name, schema version, format,
   primary key) before distribution.

Validation failures return `422` and a message naming the first offending file or field.
`409` means the extension is disabled or another pack operation conflicts; `403` means a
required grant is missing; `413` means the archive exceeds the Data Pack limit (not the
install-package limit).

Data Pack archives are generated build output: they are ignored by version control and
never uploaded as part of the package.

## 8. Checklist

- [ ] The dataset is declared in `manifest.json` with `packs.enabled: true` and the
      manifest requests `datapacks.read` (and `datapacks.write` if the UI imports).
- [ ] `dataset_id` is stable across re-imports; `version` changes with the content.
- [ ] `record_count` and every `files[]` entry match the archive.
- [ ] Every record carries the declared primary key.
- [ ] Media paths in records resolve inside `media_root`.
- [ ] The pack is written under `dist/<slug>/packs/`, not into the install package.
- [ ] The UI shows a phase or an indeterminate indicator, not a byte percentage, and
      re-lists packs after a cancelled import.
