# Extensions Developer Guide (Tier 1)

This guide is for authoring an extension package and integrating it with the Delveta
desktop workbench and Agent. It documents the implemented Phase 1 surface only. The
platform specification lives in [EXTENSIONS_PLATFORM_SPEC.md](EXTENSIONS_PLATFORM_SPEC.md).

Tier 1 extensions are **declarative frontends**: the package ships HTML/CSS/JS and
datasets, runs inside a sandboxed frame, and reaches the host only through the Bridge.
The host never executes package JavaScript on the server, never runs SQL or shell from a
manifest, and never gives a frame the account bearer.

An author produces two different artifacts:

| Artifact | Contains | Distributed as |
| --- | --- | --- |
| **Extension Package** | code, UI, manifest, and a small default dataset | one ZIP installed once per user |
| **Data Pack** | one dataset instance plus its media, no code | one ZIP per dataset, imported by the user at runtime |

They have separate intake limits and separate lifecycles. Do not embed a large dataset in
the Extension Package to avoid the runtime import; ship the small built-in default and
put user content in Data Packs. See [Extension Data Pack
Format](EXTENSIONS_DATAPACK_FORMAT.md).

---

## 1. What an extension can do

| Surface | How it works | Bound by |
| --- | --- | --- |
| UI | A packaged HTML entry mounted in an `ext://` iframe | sandbox attributes, CSP, its own origin |
| Storage | Key/value rows in declared collections | `storage.read` / `storage.write` grants |
| Static data | Packaged `data/*.json`, `*.jsonl`, `*.csv` read by Agent tools | the installed version directory |
| Assets | Signed URLs for packaged images/audio/fonts | per-user + per-extension + per-version token |
| Agent context | Push "what the user is looking at" to one turn | `agent.invoke` grant, 8 KiB, consumed once |
| Agent tools | Declarative executors called by the model | per-request visibility + execution-time DB checks |

What an extension **cannot** do: run Node or Electron APIs, read the host DOM or
cookies, open arbitrary files or sockets, call the host IPC, read another extension's
or another user's data, or expose a function to the model without declaring it.

---

## 2. Package layout

A package is a ZIP whose root contains `manifest.json`:

```
my-extension/
  manifest.json          required
  index.html             entry (any relative path; must exist)
  app.js
  styles.css
  data/glossary.json     static datasets for static_query / static_lookup
  ui/media/chime.wav     packaged assets (assets.media_root default: ui/media)
```

Package layout rules:

- `packs/` is reserved for imported Data Packs and must not appear in a package;
- a package cannot exceed 512 MiB and cannot contain more than 5000 entries;
- a large corpus belongs in Data Packs, whose limits are configured separately.

Archive rules:

- only these suffixes are accepted: `.html .htm .css .js .mjs .json .jsonl .txt .md
  .csv .yaml .yml .wasm .png .jpg .jpeg .webp .gif .svg .ico .avif .mp3 .wav .ogg .m4a
  .opus .flac .woff .woff2 .ttf .otf`;
- no symlinks, special files, encrypted entries, absolute paths, drive letters, `..`,
  or control characters;
- defaults (all configurable through `extension_*` settings): archive ≤ 512 MiB,
  single file ≤ 256 MiB, total uncompressed ≤ 1 GiB, ≤ 5000 entries, ≤ 12 directories
  deep, ≤ 240 characters per path, ≤ 200:1 compression ratio.

The sample packages in `examples/extensions/` are built with
`python scripts/build_sample_extensions.py` (the script zips the names listed in its
`PACKAGES` tuple into `examples/extensions/dist/`).

---

## 3. Manifest reference

```json
{
  "manifest_version": 1,
  "runtime_tier": 1,
  "host_api_version": "1.0",
  "id": "my-extension",
  "name": "My Extension",
  "version": "1.0.0",
  "entry": "index.html",
  "permissions": ["storage.read", "storage.write", "agent.invoke"],
  "data_schema": {
    "collections": {
      "notes": {
        "primary_key": "title",
        "fields": {
          "title": { "type": "string" },
          "body": { "type": "string" },
          "tag": { "type": "string" },
          "priority": { "type": "integer" }
        },
        "indexes": [["tag"]]
      }
    }
  },
  "agent_tools": [
    {
      "tool_id": "notes_search",
      "name": "Search notes",
      "description": "Search this user's saved notes by title, tag or body.",
      "input_schema": {
        "type": "object",
        "properties": {
          "tag": { "type": "string" },
          "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
        },
        "additionalProperties": false
      },
      "output_schema": { "type": "object" },
      "execution": { "type": "storage_query", "collection": "notes" },
      "permissions": ["search"],
      "timeout_ms": 5000
    }
  ],
  "contributions": {
    "tools": [{ "id": "notes", "label": "Notes", "entry": "index.html" }]
  },
  "configuration": {
    "schema": { "type": "object", "properties": { "theme": { "type": "string" } } },
    "defaults": { "theme": "light" }
  },
  "assets": { "media_root": "ui/media" }
}
```

### Top-level fields

| Field | Required | Rules |
| --- | --- | --- |
| `manifest_version` | yes | must be `1` |
| `runtime_tier` | no | must be `1` (default `1`); Tier 2 is not implemented |
| `host_api_version` | no | `1`, `1.0`, `1.0.0`, `^1` or `^1.0` |
| `id` | yes | `^[a-z0-9][a-z0-9._-]{1,62}$`; immutable for the install |
| `name` | yes | 1–80 characters |
| `version` | yes | semantic `X.Y.Z` (optional `-pre`/`+build` suffix) |
| `entry` | yes | safe relative path; must be in the archive |
| `permissions` | no | subset of the host permission vocabulary below |
| `data_schema.collections` | no | see storage below |
| `datasets` | no | ≤ 16 dataset declarations; package default + optional user Data Packs (see [Data Pack format](EXTENSIONS_DATAPACK_FORMAT.md)) |
| `agent_tools` | no | ≤ 64 declarations; see Agent tools |
| `contributions.tools` | no | ≤ 16 UI entry points `{id, label, entry, icon?}` |
| `tool_entries` | no | list of `{tool_id}`; every id must be a declared agent tool |
| `configuration` | no | `{schema, defaults}`; stored JSON ≤ 64 KiB |
| `assets.media_root` | no | safe relative path, default `ui/media` |
| `resources.data_root` | no | must be `data` if present |

Host permissions:

| Permission | Enforced by |
| --- | --- |
| `storage.read` | storage `get`/`query` (Bridge, REST, and read executors) |
| `storage.write` | storage `put`/`delete` (Bridge, REST, and write executors) |
| `datapacks.read` | listing Data Packs, and mounting imported packs in static executors |
| `datapacks.write` | importing and deleting Data Packs |
| `agent.invoke` | `delveta.agent.setContext` / `POST /extensions/{id}/agent/context` |
| `config.read`, `config.write`, `user.context`, `media.read`, `ai.chat`, `ui.host` | reserved vocabulary; accepted and grantable, but no Phase 1 host API is gated by them |

Installing grants nothing. Enabling requires **every** declared permission to be
granted; revoking one of them disables the extension.

### Storage collections

- collection name: `^[a-z][a-z0-9_]{1,39}$`;
- `fields` is a non-empty object; each field maps to `{ "type": … }` with a JSON type;
- `primary_key` must name a declared field (it is metadata: the item key is chosen by
  the caller, not derived from it);
- `indexes` is a list of non-empty field-name lists.

Field types are validated at install and used to reject undeclared fields in writes and
filters at runtime. They do not coerce values.

---

## 4. Frame SDK

Load the SDK from the reserved path (it is served by the host; never ship your own):

```html
<script src="sdk/delveta-extension.js"></script>
```

The frame document is mounted by the desktop host with:

```html
<iframe sandbox="allow-scripts allow-same-origin allow-forms"
        allow="autoplay; fullscreen" referrerpolicy="no-referrer">
```

`allow-same-origin` is what gives the package its real `ext://u<scope>.<id>` origin, so
`localStorage` is private to that install. The frame has no Node, no `require`, no host
DOM access, and no account token.

### `window.delveta`

| Member | Description |
| --- | --- |
| `delveta.ready` | Promise resolving with `{extension_id, name, version, scope}` once the host port arrives |
| `delveta.info()` | The same object, or `null` before init |
| `delveta.onReady(fn)` | Callback form; returns an unsubscribe function |
| `delveta.call(method, params)` | Escape hatch for the methods below (30 s timeout, error code `BRIDGE_TIMEOUT`); a third `timeoutMs` argument overrides it, `0` disables it |
| `delveta.on(event, fn)` | One-way host → frame events; returns an unsubscribe function. Today: `datapacks.progress` |
| `delveta.storage.get(collection, key)` | Row or `null` |
| `delveta.storage.query(collection, {filter, order, limit, offset})` | `{items, limit, offset}` |
| `delveta.storage.put(collection, key, value, expectedVersion?)` | Written row |
| `delveta.storage.remove(collection, key, expectedVersion?)` | `{deleted, key}` |
| `delveta.config.get()` | `{config, version}` |
| `delveta.agent.setContext(context)` | `{ok: true}` after the block is queued |
| `delveta.assets.sign(paths)` | `{version, tokens, urls}` for up to 64 paths (REST allows 200); `["*"]` returns the document token and no URL for that entry |
| `delveta.assets.url(path, token)` | `ext://…/<path>?t=<token>` |
| `delveta.datapacks.list()` | `{extension_id, datapacks: [...]}` |
| `delveta.datapacks.import(file, {transferId?, onProgress?, signal?, timeoutMs?})` | Streams the `File` to the host and resolves with the import response |
| `delveta.datapacks.cancel(transferId)` | Aborts an in-flight import and removes the partial upload |
| `delveta.datapacks.remove(packId)` | Deletes one pack's row and files |

Data Packs are described in [Extension Data Pack Format](EXTENSIONS_DATAPACK_FORMAT.md).

Bridge errors reject with an `Error` whose `code` is one of `UNKNOWN_METHOD`,
`INVALID_COLLECTION`, `INVALID_KEY`, `INVALID_PATHS`, `INVALID_CONTEXT`,
`CONTEXT_TOO_LARGE`, `NO_SESSION`, `INVALID_FILE`, `INVALID_PACK_ID`, `TRANSFER_BUSY`,
`CANCELLED`, `NETWORK_ERROR`, `HOST_ERROR`, or an HTTP-shaped `HTTP_<status>`
(for example `HTTP_403`, `HTTP_409`, `HTTP_413`, `HTTP_422`).

### Storage row shape

```json
{ "key": "note-1", "value": { … }, "row_version": 3, "updated_at": "…" }
```

`value` must be an object whose keys are declared fields; its JSON must be ≤ 256 KiB.
Writes with `expected_version` are optimistic: a mismatch rejects with
`HTTP_409` and the message `write conflict: the row changed since it was read`.
Rows are scoped to one user **and** one extension; there is no API that can widen that
scope.

### Query DSL

`filter`/`filters` accepts a single clause, a list of clauses (AND), or `{"and": [...]}`:

```json
{ "field": "tag", "op": "eq", "value": "field" }
```

Operators: `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `contains`, `starts_with`,
`is_null`. `in` needs a non-empty list; `contains`/`starts_with` are case-insensitive
substring/prefix matches. Fields must be declared in the collection.

`order` is `{field, direction}` or a list of them (`asc` default, `desc` supported).
`limit` is 1–200 (default 50), `offset` ≥ 0.

---

## 5. Agent tools

Tools declared under `agent_tools` are callable by the Agent when:
1. the extension is **enabled** for that user, and
2. the request's tool scope includes the tool (computed per turn from the caller's
   enabled extensions; the default scope is empty and fails closed).

The model-visible name is derived, not chosen by the manifest:

```
ext__<extension-id-slug:20>__<tool-id-slug:30>__<sha1(extension\0tool)[:6]>
```

Contracts are global and immutable per `(extension_id, tool_id)`, so one user's install
can never rename or redefine another user's tool. Disabling hides the tool; it does not
unregister anything.

Each call re-reads the database: a disabled extension fails with `EXTENSION_DISABLED`,
a missing grant with `PERMISSION_DENIED`. Identity (`owner_id`, `extension_id`, `tool_id`,
version, collection) always comes from the server context — extra keys in model
arguments are ignored.

### Executors

| `execution.type` | Reads/writes | Required declarations |
| --- | --- | --- |
| `static_query` | a declared dataset: packaged default + imported packs | `dataset`; optional `fields`, `match` |
| `static_lookup` | the same, one row by key | `dataset`, `key_field` |
| `storage_get` | one storage row | `collection`, host `storage.read`, tool `read`/`search` |
| `storage_query` | storage rows | same |
| `storage_put` | upsert a storage row | `collection`, host `storage.read`+`storage.write`, tool `write` |
| `storage_delete` | delete one row | same |

Argument mapping (all executors):

- top-level declared field names become `eq` filters (for `static_query` the declared
  `fields` list, otherwise the dataset's keys; for storage the collection's fields);
- `filter` / `filters` use the same DSL as the Bridge; `order`, `limit`, `offset` page;
- `static_query` additionally accepts `query` (case-insensitive substring over `match`);
- `static_lookup` accepts `key`, or a field named like `key_field`;
- `storage_get` and `storage_delete` require `key`;
- `storage_put` requires `key` and an object `value` with declared fields only.

For a dataset declared under `datasets`, static executors read the packaged default
first, then every imported pack in `(imported_at, pack_id)` order. The dataset's
`primary_key` de-duplicates first-wins (so the package overrides a pack row with the same
key), and declared rows carry `_dataset_id` / `_origin`. A deleted pack disappears from
the next query. A dataset with `packs.enabled` requires the `datapacks.read` grant at
execution time.

Limits: arguments ≤ 64 KiB, result ≤ 1 MiB, `timeout_ms` 100–30000 (default 5000).
Every call writes an audit row with metadata (tool, outcome, sizes) and never the value
payload.

---

## 6. Extension → Agent context

```js
await delveta.agent.setContext({
  view: "notes",
  selected: { title: "Tidal flats", tag: "field" }
});
```

- requires the `agent.invoke` grant and an open chat session;
- the payload is an object of at most 8 KiB; the newest block per extension replaces
  the previous one; at most 4 extensions' blocks are kept per `(user, session)`;
- stored in Redis with a 30-minute TTL, keyed by user + session;
- consumed by exactly one Agent turn, rendered as fenced untrusted data, and never
  treated as an instruction or a tool grant.

Python producers can use the same REST route (see below); the desktop host also calls
it for the frame.

---

## 7. Assets

```js
const { tokens } = await delveta.assets.sign(["ui/media/chime.wav"]);
const url = delveta.assets.url("ui/media/chime.wav", tokens["ui/media/chime.wav"]);
const audio = new Audio(url);
```

- tokens are HMAC-signed over user + extension + version + path + expiry, with a
  configurable TTL (`extension_asset_url_ttl_seconds`);
- `GET` and byte `Range` requests are supported (`206` with `Content-Range`);
- the entry document is signed with a document token (`path: "*"`) so its relative CSS,
  JS and media load without their own query string; the Electron host caches that token
  per `ext://` origin for its lifetime. The token still names one user, extension and
  version, and path resolution refuses traversal;
- asset requests are private (`Cache-Control: private, max-age=60`) and carry CSP.

Packaged files are served from the installed version directory. The shell never reads
the package directory directly. Data Pack media uses the same route with a
`packs/<pack_id>/…` path: the row is checked against the token's owner and extension
before the file is resolved, and the frame's document token covers relative pack
requests. See [Extension Data Pack Format](EXTENSIONS_DATAPACK_FORMAT.md).

---

## 8. Lifecycle and REST surface

States: `installed` → `enabled` → `disabled` → `updated` / `uninstalled`.
Uninstalling removes files and contracts but **retains storage**; only an explicit
"delete data" removes rows. Reinstalling sees the retained data. Data Pack rows and files
are removed on uninstall; disabling keeps them and updating the package leaves `packs/`
untouched.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/extensions` | installs for the caller |
| `GET` | `/extensions/session` | mount data: `scope`, `origin`, `entry_url`, `enabled` |
| `POST` | `/extensions/import` | multipart `file`; installs with no grants |
| `POST` | `/extensions/{id}/update` | multipart `file`; keeps grants and data, fails atomically |
| `GET` | `/extensions/{id}` | detail: manifest, config, versions, tools |
| `POST` | `/extensions/{id}/enable` \| `/disable` | enable requires all declared grants |
| `POST` | `/extensions/{id}/permissions` | `{"grant": [...]}`; unrequested names are refused |
| `PUT` | `/extensions/{id}/config` | `{"config": {...}}` |
| `DELETE` | `/extensions/{id}` | uninstall, retain data |
| `DELETE` | `/extensions/{id}/data` | delete all storage rows |
| `POST` | `/extensions/{id}/storage/{collection}/query` | `{filter, order, limit, offset}` |
| `GET`/`PUT`/`DELETE` | `/extensions/{id}/storage/{collection}/{key}` | item read/upsert/delete |
| `POST` | `/extensions/{id}/agent/context` | `{session_id, context}` |
| `GET` | `/extensions/{id}/datapacks` | packs imported by the caller |
| `POST` | `/extensions/{id}/datapacks` | multipart `file`; streamed archive import |
| `DELETE` | `/extensions/{id}/datapacks/{pack_id}` | remove one pack; progress is retained |
| `POST` | `/extensions/{id}/assets/sign` | `{paths: [...]}`; `["*"]` for the document token |
| `GET` | `/extensions/{id}/assets/{path}` | `?t=<token>&s=<scope>`; also `packs/<pack_id>/…` |
| `GET` | `/extensions/-/sdk.js` | the frame SDK |

Status mapping: install/update/Data Pack validation `422`; conflicting re-install or
pack state `409`; permission/enable/asset binding `403`; unknown item, collection, pack
or extension `404`; package or Data Pack too large `413`; unsigned asset request `401`.

---

## 9. Local development workflow

1. Create the package directory (for example `extensions/vocab4k-ai/`).
2. Validate and zip it with `manifest.json` at the root:

   ```bash
   python scripts/validate_extension.py extensions/my-extension
   python scripts/package_extension.py extensions/my-extension --out dist/my-extension.zip
   ```

   The packager writes a deterministic archive (fixed timestamps, sorted entries) and
   refuses structural errors. `--force` is only for demonstrating resource-limit
   violations, never for shipping.
3. Start the dev stack (`docker compose`), then import the ZIP through the Extensions
   manager in the desktop app or `POST /extensions/import` with a signed-in token.
4. Grant the declared permissions, enable, then open the extension from the Extensions
   surface (`window.ExtensionHost.open("<id>")` in the renderer console also works).
5. Inspect the frame with DevTools: `ext://` frames are **out-of-process iframes**, so
   they appear as their own target (`/json/list`, type `iframe`), not inside the app
   page's execution context.
6. Remove test installs with `DELETE /extensions/{id}` and
   `DELETE /extensions/{id}/data`.

For the default dataset and Data Packs:

```bash
python scripts/validate_datapack.py --dir .tmp/packs/my-dataset --primary-key uid
python scripts/package_datapack.py .tmp/packs/my-dataset --out dist/packs/my-dataset.zip \
  --dataset items --dataset-id items-core-a --title "Core set A" --primary-key uid
python scripts/validate_datapack.py dist/packs/my-dataset.zip --primary-key uid
```

`package_datapack.py` embeds `datapack.json` (generated from the flags when absent),
computes the complete file list, then validates both the directory and the finished zip.
The full format is in [Extension Data Pack Format](EXTENSIONS_DATAPACK_FORMAT.md).

The repository's end-to-end acceptance harness is `.tmp/ext_acceptance.py`. It is a
test-only driver for the dev stack: it creates its own packages, installs them, drives
the real Electron renderer and backend over CDP/HTTP, and removes what it created. It is
not part of the product and is not imported by any production module.

---

## 10. Security model (what the host guarantees)

- **No host execution of package code.** Executors are a fixed verb set; there is no
  `script`, `sql`, `shell` or `http` executor, and adding one is a manifest error.
- **Origin isolation.** Each install gets `ext://u<12-hex scope>.<extension_id>`;
  `localStorage`, cookies and XHR are per-origin. A frame cannot relabel itself into
  another install because the server re-derives the scope from the token owner.
- **Server-side identity.** Owner, extension, version and collection are injected from
  the authenticated request and the stored manifest, never read from arguments.
- **Fail-closed visibility.** Extension tools are registered globally but visible only
  inside a per-request scope; the default scope is empty.
- **Grant gates.** Install grants nothing; enable requires every declared permission;
  revocation disables; execution re-checks status and grants from the database.
- **Signed assets.** Tokens are scoped and expiring; traversal is rejected after
  resolution; responses carry CSP and `nosniff`.
- **Bounded surfaces.** Storage values (256 KiB), context blocks (8 KiB / 4 per session),
  queries (200 rows), tool results (1 MiB), config (64 KiB), archive limits above, and
  separate Data Pack limits (256 MiB archive / 512 MiB expanded / 64 MiB data file).
- **Verified Data Packs.** Every pack entry is checked against the pack's own file list
  and SHA-256 before it is mounted; a record count or primary key mismatch rejects the
  whole pack and leaves no files behind.
- **Audit.** Extension tool executions and lifecycle operations leave metadata rows.

---

## 11. Known limitations

- Tier 2 (backend code) is not implemented; a package cannot run work when no extension
  page is open, beyond its declared Agent executors.
- `config.read`, `config.write`, `user.context`, `media.read`, `ai.chat` and `ui.host`
  are reserved permission names without Phase 1 host APIs.
- Asset delivery supports `GET`/`Range GET`; `HEAD` is not part of the route contract.
- There is no plugin marketplace, package signing, or automatic update channel; installs
  and updates are explicit user actions.
- Extension pages cannot receive server pushes; they poll storage or re-read on open.
  Data Pack import progress is the one host → frame event channel (`datapacks.progress`).
- Data Packs are mounted per `(owner, extension, dataset)`. Two packs cannot target the
  same `dataset_id`; re-importing a changed pack replaces it in place and keeps its
  host-generated `pack_id`.
- Web (non-Electron) hosts can use the signed asset URLs, but the `ext://` origin and
  the Electron protocol handler are desktop-only.
