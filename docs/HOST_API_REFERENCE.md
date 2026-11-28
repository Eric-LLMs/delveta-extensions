# Host API Reference

This document is the contract the Delveta host implements for Tier 1 extensions. It
describes what a package may declare, what the frame may call, and what the host
guarantees. Authoring workflow is in [EXTENSION_DEVELOPMENT.md](EXTENSION_DEVELOPMENT.md);
Data Pack content is in [DATAPACK_GUIDE.md](DATAPACK_GUIDE.md).

Tier 1 extensions are **declarative frontends**. A package ships HTML/CSS/JS and a small
default dataset, runs in a sandboxed `ext://` frame, and reaches the host only through the
Bridge. The host never executes package JavaScript on the server, never runs SQL or shell
from a manifest, and never gives a frame the account bearer.

Two artifacts are distinct:

| Artifact | Contains | Lifecycle |
| --- | --- | --- |
| **Extension Package** | code, UI, manifest, small default data | installed, updated, uninstalled as one unit |
| **Data Pack** | one dataset instance plus its media, no code | imported and removed by the user at runtime |

They have separate intake limits. A large corpus belongs in Data Packs, never in the
package.

## 1. Package layout and archive rules

A package is a ZIP whose root contains `manifest.json`:

```text
my-extension/
  manifest.json          required
  index.html             entry (any safe relative path; must exist)
  app.js
  styles.css
  data/glossary.json     packaged default data
  ui/media/chime.wav     packaged assets (assets.media_root default: ui/media)
```

Rules:

- `packs/` is reserved for imported Data Packs and must not appear in a package;
- accepted suffixes: `.html .htm .css .js .mjs .json .jsonl .txt .md .csv .yaml .yml
  .wasm .png .jpg .jpeg .webp .gif .svg .ico .avif .mp3 .wav .ogg .m4a .opus .flac
  .woff .woff2 .ttf .otf`;
- no symlinks, special files, encrypted entries, absolute paths, drive letters, `..`, or
  control characters; duplicate entries are refused;
- install limits (all configurable through `extension_*` settings): archive ≤ 512 MiB,
  single file ≤ 256 MiB, total uncompressed ≤ 1 GiB, ≤ 5000 entries, ≤ 12 directories
  deep, ≤ 240 characters per path, ≤ 200:1 compression ratio.

Resource-limit violations are refused at install. The repository validator reports the
same limits so a package can be checked before distribution.

## 2. Manifest reference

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
| `id` | yes | `^[a-z0-9][a-z0-9._-]{1,62}$`; the install identity, immutable for an install |
| `name` | yes | 1–80 characters |
| `version` | yes | semantic `X.Y.Z` with an optional `-pre` / `+build` suffix; ≤ 40 characters |
| `entry` | yes | safe relative path; must exist in the archive |
| `permissions` | no | subset of the host permission vocabulary |
| `data_schema.collections` | no | see Storage |
| `datasets` | no | ≤ 16 declarations; packaged default plus optional user Data Packs |
| `agent_tools` | no | ≤ 64 declarations; see Agent tools |
| `contributions.tools` | no | ≤ 16 UI entry points `{id, label, entry, icon?}` |
| `tool_entries` | no | list of `{"tool_id": "…"}`; each id must be a declared agent tool |
| `configuration` | no | `{schema, defaults}`; stored JSON ≤ 64 KiB |
| `assets.media_root` | no | safe relative path, default `ui/media` |
| `resources.data_root` | no | must be `data` if present |

`id` is chosen by the author. The host does not generate it. Install, update matching,
the `ext://` origin and the model-visible tool names all derive from this value.

### Permissions

| Permission | Enforced by |
| --- | --- |
| `storage.read` | storage `get` / `query` (Bridge, REST, read executors) |
| `storage.write` | storage `put` / `delete` (Bridge, REST, write executors) |
| `datapacks.read` | listing Data Packs, and mounting imported packs in static executors |
| `datapacks.write` | importing and deleting Data Packs |
| `local_data.read` | `delveta.localData.*` and the per-extension `__localdata/<grant_id>/<path>` URL namespace. A grant is created only by the desktop's native picker and is stored per computer; reads are confined to the granted folder. |
| `local_data.write` | `delveta.localData.writeImage` / `removeImage`. A separate grant from reading: only `saved-*` raster images (webp/png/jpg/gif, at most 256 KiB) directly inside an existing folder of the grant; packaged media is never touched and folders are never created. |
| `agent.invoke` | `delveta.agent.setContext` and `POST /api/extensions/{id}/agent/context` |
| `config.read`, `config.write`, `user.context`, `media.read`, `ai.chat`, `ui.host` | reserved vocabulary; accepted and grantable, but no Phase 1 host API is gated by them |

Installing grants nothing. Enabling requires **every** declared permission to be granted;
revoking one disables the extension.

### Storage collections

- collection name: `^[a-z][a-z0-9_]{1,39}$`;
- `fields` is a non-empty object; each field maps to `{ "type": … }` with a JSON type;
- `primary_key` must name a declared field (metadata: the item key is chosen by the
  caller, not derived from it);
- `indexes` is a list of non-empty field-name lists.

Field types are validated at install and used to reject undeclared fields in writes and
filters. They do not coerce values.

### Schema restrictions

Tool and configuration schemas accept only these keywords: `type`, `properties`,
`required`, `items`, `enum`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`,
`additionalProperties`, `description`, `title`, `default`. Anything else is refused, so a
manifest cannot smuggle a remote `$ref` or an arbitrary regex engine into the host.

## 3. Frame isolation and the Bridge SDK

The host mounts the entry document in an out-of-process iframe:

```html
<iframe sandbox="allow-scripts allow-same-origin allow-forms"
        allow="autoplay; fullscreen" referrerpolicy="no-referrer">
```

`allow-same-origin` gives the package its real `ext://u<12-hex scope>.<id>` origin, so
`localStorage`, cookies and XHR are private to that install. The frame has no Node, no
`require`, no host DOM access and no account token.

Load the SDK from the reserved path; the host serves it and proxies it:

```html
<script src="sdk/delveta-extension.js" defer></script>
```

Never bundle or ship your own copy of the SDK.

### `window.delveta`

| Member | Description |
| --- | --- |
| `delveta.ready` | Promise resolving with `{extension_id, name, version, scope}` once the host port arrives |
| `delveta.info()` | The same object, or `null` before init |
| `delveta.onReady(fn)` | Callback form; returns an unsubscribe function |
| `delveta.call(method, params, timeoutMs?)` | Escape hatch for the methods below (30 s default; `0` disables the timeout) |
| `delveta.on(event, fn)` | One-way host → frame events; returns an unsubscribe function. Today: `datapacks.progress` |
| `delveta.storage.get(collection, key)` | Row or `null` |
| `delveta.storage.query(collection, {filter, order, limit, offset})` | `{items, limit, offset}` |
| `delveta.storage.put(collection, key, value, expectedVersion?)` | Written row |
| `delveta.storage.remove(collection, key, expectedVersion?)` | `{deleted, key}` |
| `delveta.config.get()` | `{config, version}` |
| `delveta.agent.setContext(context)` | `{ok: true}` after the block is queued |
| `delveta.assets.sign(paths)` | `{version, tokens, urls}` for up to 64 paths; `["*"]` returns the document token |
| `delveta.assets.url(path, token)` | An `ext://…/<path>?t=<token>` URL |
| `delveta.datapacks.list()` | `{extension_id, datapacks: [...]}` |
| `delveta.datapacks.import(file, {transferId, onProgress, signal, timeoutMs})` | Sends the `File` to the host and resolves with the import response |
| `delveta.datapacks.cancel(transferId)` | Stops waiting for an import on the client; see the Data Pack guide |
| `delveta.datapacks.remove(packId)` | Deletes one pack's row and files |
| `delveta.localData.list()` | `[{grant_id, label, created_at, available}]`; grants for this extension on this computer, never an absolute path |
| `delveta.localData.pickDirectory()` | Opens the native folder picker; resolves with a grant or `null` when cancelled (5 min timeout) |
| `delveta.localData.files(grantId, relative?)` | One directory level under the grant: `[{name, type: "dir"|"file", size?}]`; symlinks are skipped |
| `delveta.localData.revoke(grantId)` | Forgets one grant for this extension; the files stay on disk |
| `delveta.localData.url(grantId, relative)` | Same-origin `__localdata` URL; no token, and the host re-checks the session permission on every read |
| `delveta.localData.writeImage(grantId, relative, bytes)` | Writes one `saved-*` image into an existing folder; requires `local_data.write` |
| `delveta.localData.removeImage(grantId, relative)` | Removes one `saved-*` image; requires `local_data.write` |

Bridge errors reject with an `Error` whose `code` is one of `UNKNOWN_METHOD`,
`INVALID_COLLECTION`, `INVALID_KEY`, `INVALID_PATHS`, `INVALID_CONTEXT`,
`CONTEXT_TOO_LARGE`, `NO_SESSION`, `INVALID_FILE`, `INVALID_PACK_ID`, `TRANSFER_BUSY`,
`CANCELLED`, `GRANT_NOT_FOUND`, `INVALID_GRANT`, `NETWORK_ERROR`, `HOST_ERROR`, or an
HTTP-shaped `HTTP_<status>`.

### Storage row shape

```json
{ "key": "note-1", "value": { }, "row_version": 3, "updated_at": "…" }
```

`value` must be an object whose keys are declared fields; its JSON must be ≤ 256 KiB.
Writes with `expected_version` are optimistic: a mismatch rejects with `HTTP_409`. Rows
are scoped to one user **and** one extension; no API widens that scope.

### Query DSL

`filter` / `filters` accepts one clause, a list of clauses (AND), or `{"and": [...]}`:

```json
{ "field": "tag", "op": "eq", "value": "field" }
```

Operators: `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `contains`, `starts_with`,
`is_null`. `in` needs a non-empty list; `contains` and `starts_with` are
case-insensitive. Fields must be declared in the collection.

`order` is `{field, direction}` or a list of them (`asc` default, `desc` supported).
`limit` is 1–200 (default 50), `offset` ≥ 0.

## 4. Agent tools

A declared tool is callable when the extension is enabled for the caller and the turn's
tool scope includes it. The scope is computed per turn from the caller's enabled
extensions; the default scope is empty and fails closed.

The model-visible name is derived, not chosen by the manifest:

```text
ext__<extension-id-slug:20>__<tool-id-slug:30>__<sha1(extension_id \0 tool_id)[:6]>
```

Contracts are global and immutable per `(extension_id, tool_id)`. Disabling hides the
tool; it does not unregister anything. Every call re-reads the database: a disabled
extension fails with `EXTENSION_DISABLED`, a missing grant with `PERMISSION_DENIED`.
Identity (`owner_id`, `extension_id`, `tool_id`, version, collection) always comes from
the server context; extra keys in model arguments are ignored.

### Tool declaration rules

- `tool_id` matches `^[a-z][a-z0-9_]{1,39}$` and is unique in the manifest;
- `description` is required, 1–1024 characters;
- `name` is optional; when omitted it defaults to `tool_id`; at most 80 characters;
- `input_schema` must describe an object and must set `additionalProperties: false`;
- `output_schema` is required and must be a valid schema object;
- `permissions` is a subset of `read`, `search`, `write`;
- `destructive` is an optional boolean;
- `timeout_ms` is 100–30000 (default 5000).

### Executors

| `execution.type` | Reads/writes | Required declarations |
| --- | --- | --- |
| `static_query` | a declared dataset: packaged default plus imported packs | `dataset`; optional `fields`, `match` |
| `static_lookup` | the same, one row by key | `dataset`, `key_field` |
| `storage_get` | one storage row | `collection`, host `storage.read`, tool `read`/`search` |
| `storage_query` | storage rows | same |
| `storage_put` | upsert a storage row | `collection`, host `storage.read` + `storage.write`, tool `write` |
| `storage_delete` | delete one row | same |

Argument mapping:

- top-level declared field names become `eq` filters;
- `filter` / `filters` use the same DSL as the Bridge; `order`, `limit`, `offset` page;
- `static_query` additionally accepts `query` (case-insensitive substring over `match`);
- `static_lookup` accepts `key`, or a field named like `key_field`;
- `storage_get` and `storage_delete` require `key`;
- `storage_put` requires `key` and an object `value` with declared fields only.

For a declared dataset, static executors read the packaged default first, then every
imported pack in `(imported_at, pack_id)` order. The dataset's `primary_key`
de-duplicates first-wins. Declared rows carry `_dataset_id` and `_origin`. A dataset with
`packs.enabled` requires `datapacks.read` at execution time.

Limits: arguments ≤ 64 KiB, result ≤ 1 MiB. Every call writes an audit row with metadata
(tool, outcome, sizes) and never the value payload.

## 5. Extension → Agent context

```js
await delveta.agent.setContext({
  view: "notes",
  selected: { title: "Tidal flats", tag: "field" }
});
```

- requires the `agent.invoke` grant and an open chat session;
- the payload is an object of at most 8 KiB; the newest block per extension replaces the
  previous one; at most 4 extensions' blocks are kept per `(user, session)`;
- stored in Redis with a 30-minute TTL, keyed by user and session;
- consumed by exactly one Agent turn, rendered as fenced untrusted data, and never
  treated as an instruction or a tool grant.

## 6. Assets

```js
const { tokens } = await delveta.assets.sign(["ui/media/chime.wav"]);
const url = delveta.assets.url("ui/media/chime.wav", tokens["ui/media/chime.wav"]);
const audio = new Audio(url);
```

- tokens are HMAC-signed over user + extension + version + path + expiry, with a
  configurable TTL (`extension_asset_url_ttl_seconds`);
- the Bridge signs up to 64 paths per call; the REST route accepts up to 200;
- `GET` and byte `Range` requests are supported (`206` with `Content-Range`);
- the entry document is signed with a wildcard token (`path: "*"`) so its relative CSS,
  JS and media load without their own query string; the Electron host caches that token
  per `ext://` origin for its lifetime. The token still names one user, extension and
  version, and path resolution refuses traversal;
- asset responses are private (`Cache-Control: private, max-age=60`) and carry CSP.

Packaged files are served from the installed version directory; the shell never reads
the package directory directly. Data Pack media uses the same route with a
`packs/<pack_id>/…` path, checked against the token's owner and extension before the file
is resolved. See [DATAPACK_GUIDE.md](DATAPACK_GUIDE.md).

## 7. Data Packs

Data Packs are declared per dataset. A dataset declaration names its fields, primary key,
optional packaged default, and whether user packs may be mounted. Import, merge and
media rules are in [DATAPACK_GUIDE.md](DATAPACK_GUIDE.md).

## 8. Lifecycle and HTTP surface

States: `installed` → `enabled` → `disabled` → `updated` / `uninstalled`.

Uninstalling removes files and tool contracts but **retains storage**; only an explicit
"delete data" removes rows. Reinstalling sees the retained data. Data Pack rows and files
are removed on uninstall; disabling keeps them, and updating the package leaves `packs/`
untouched.

Clients call the API through the `/api` prefix; the Electron host proxies `/api/...` to
the API service. Asset and SDK paths are mounted outside that prefix on the backend.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/extensions` | installs for the caller |
| `GET` | `/api/extensions/session` | mount data: `scope`, `origin`, `entry_url`, `enabled` |
| `POST` | `/api/extensions/import` | multipart `file`; installs with no grants |
| `POST` | `/api/extensions/{id}/update` | multipart `file`; keeps grants and data, fails atomically |
| `GET` | `/api/extensions/{id}` | detail: manifest, config, versions, tools |
| `POST` | `/api/extensions/{id}/enable` \| `/disable` | enable requires all declared grants |
| `POST` | `/api/extensions/{id}/permissions` | `{"grant": [...]}`; unrequested names are refused |
| `PUT` | `/api/extensions/{id}/config` | `{"config": {...}}` |
| `DELETE` | `/api/extensions/{id}` | uninstall, retain data |
| `DELETE` | `/api/extensions/{id}/data` | delete all storage rows |
| `POST` | `/api/extensions/{id}/storage/{collection}/query` | `{filter, order, limit, offset}` |
| `GET` / `PUT` / `DELETE` | `/api/extensions/{id}/storage/{collection}/{key}` | item read / upsert / delete |
| `POST` | `/api/extensions/{id}/agent/context` | `{session_id, context}` |
| `GET` | `/api/extensions/{id}/datapacks` | packs imported by the caller |
| `POST` | `/api/extensions/{id}/datapacks` | multipart `file`; streamed archive import |
| `DELETE` | `/api/extensions/{id}/datapacks/{pack_id}` | remove one pack; storage is retained |
| `POST` | `/api/extensions/{id}/assets/sign` | `{paths: [...]}`; `["*"]` for the document token |
| `GET` | `/api/extensions/{id}/assets/{path}` | `?t=<token>`; also `packs/<pack_id>/…` |
| `GET` | `/api/extensions/-/sdk.js` | the frame SDK source |

Status mapping: install/update/Data Pack validation `422`; conflicting re-install or pack
state `409`; permission/enable/asset binding `403`; unknown item, collection, pack or
extension `404`; package or Data Pack too large `413`; unsigned asset request `401`.

## 9. Security model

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
- **Bounded surfaces.** Storage values 256 KiB, context blocks 8 KiB / 4 per session,
  queries 200 rows, tool results 1 MiB, config 64 KiB, and the archive limits above.
  Data Pack limits are separate.
- **Verified Data Packs.** Every pack entry is checked against the pack's own file list
  and SHA-256 before it is mounted; a record-count or primary-key mismatch rejects the
  whole pack and leaves no files behind.
- **Audit.** Extension tool executions and lifecycle operations leave metadata rows.

## 10. Compatibility and limitations

- The host API version is `1.0`; `host_api_version` must be one of the accepted forms
  listed above.
- Tier 2 (backend code) is not implemented. A package cannot run work when no extension
  page is open, beyond its declared Agent executors.
- `config.read`, `config.write`, `user.context`, `media.read`, `ai.chat` and `ui.host`
  are reserved permission names without Phase 1 host APIs.
- Asset delivery supports `GET` and `Range GET`; `HEAD` is not part of the contract.
- There is no marketplace, package signing or automatic update channel. Installs and
  updates are explicit user actions.
- Extension pages cannot receive server pushes; they poll storage or re-read on open.
  Data Pack import events are the one host → frame channel.
- Data Packs are mounted per `(owner, extension, dataset_id)`. Two packs cannot target
  the same `dataset_id`; re-importing a changed pack replaces it in place and keeps its
  host-generated `pack_id`.
- Web hosts can use signed asset URLs, but the `ext://` origin and its protocol handler
  are desktop-only.
