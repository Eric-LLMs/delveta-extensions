# vocab4k-ai acceptance report

Extension source: `extensions/vocab4k-ai`

Host: Delveta desktop (Electron renderer + API on `127.0.0.1:8300`), real Postgres and
Redis. The generic Extensions Framework and the Data Pack platform were implemented in
the host under this authorization; this report covers both the extension and the host
surfaces it uses.

## Artifacts

| Artifact | Value |
| --- | --- |
| Extension package | `dist/vocab4k-ai/vocab4k-ai-1.1.0.zip` |
| ZIP bytes | 331,256 |
| Archive entries | 26 |
| ZIP SHA-256 | `1bb39bea8aff9560ebf8c951999116b3a3aaf7eb9bfaf83298fd7d4be55239d2` |
| Package version | 1.1.0 |
| Declared tools | 4 |
| Built-in dataset | `words` (5 demo records) |
| Data Packs | `dist/vocab4k-ai/packs/vocab4k-book-{1..6}.zip` |
| Pack size | 35.2–39.0 MB each |
| Pack records | 600 each |
| Pack archive limits | 256 MiB, 5,000 entries, 64 MiB per file, 512 MiB total |

The extension package carries no course data. Each Book is a separately validated Data
Pack with its own media directory and `dataset_id` (`vocab4k-book-1` … `vocab4k-book-6`).
Install-package limits and Data-Pack limits are configured separately; importing a pack
never widens or bypasses the install limit.

Package validation:

```text
validate_extension.py --project vocab4k-ai
  files=26 version=1.1.0 tools=4 datasets=["words"] — 0 errors, 0 warnings, 0 limit errors

validate_datapack.py dist/vocab4k-ai/packs/vocab4k-book-N.zip --primary-key word_id
  records=600 — valid for all six packs
```

## Real-machine results

Driven by an external host-side harness over CDP against the running desktop and the
running API. The harness lives in the Delveta host repository's scratch directory
(`.tmp/datapack_acceptance.py`); it is not part of this repository and is not a runtime
dependency of the extension. Every import, delete, search, review and executor call
below is a real request; no model turn is started, so no paid inference happens.

**82 checks, 82 passed, 0 failed.**

| Area | Checks | Result | Evidence |
| --- | --- | --- | --- |
| Package | Lightweight core below 1 MB, no embedded course data | 2/2 PASS | 331,256 bytes, 26 entries, 5 demo words |
| Data Packs | Six generated packs validate | 6/6 PASS | 600 records each |
| Install | Clean slate, disabled install, grant refusal, enable | 5/5 PASS | Enable before grant → 403; install → 200; enable after grant → 200 |
| Origin | Session exposes `ext://u<scope>.vocab4k-ai` and datasets | 1/1 PASS | `datasets=['words']` |
| B2 entry | Shortcut card in More → Tools opens the extension | 2/2 PASS | 4 cards, one Vocabulary 4K; click mounts the frame |
| Demo | Five built-in words, flip, image, MP3 Range | 5/5 PASS | 5 rows; `206` with `bytes 0-99` |
| Import via UI | Book 1 and Book 2 through the real Bridge | 2/2 PASS | 21.5 s / 19.9 s; `Ready.` from the server list |
| Import status | Waiting text, no cancel control, indeterminate bar | 2/2 PASS | “Uploading and processing the data pack…”, no `#pack-cancel`, no `value` on `<progress>` |
| Import status | One success message, no duplicated rows | 1/1 PASS | Exactly demo + Book rows, no duplicates |
| Mount | Two Books, selectors, distinct media paths | 4/4 PASS | 1,205 words; both pack media roots resolve |
| Progress | Stable dataset identities per pack | 2/2 PASS | `vocab4k-book-1::…`, `vocab4k-book-2::…` |
| Media | Signed URLs, Range 206, seek, second pack | 4/4 PASS | 2,048-byte ranges from two different packs |
| Search | Cross-Book search and source switching | 2/2 PASS | “2 matches across 3 mounted datasets” |
| Review | Due badge and one queue across datasets | 4/4 PASS | Badge 3; `1 of 3`; history rows appended |
| Progress view | Per-Book summary for every dataset | 1/1 PASS | Three mounted datasets listed |
| Agent executors | Four tools with the page closed | 6/6 PASS | Real executor path; annotations `_dataset_id` / `_origin`; shared `word_id` served once with two progress identities |
| Delete pack | UI delete, progress retained, media unserved | 5/5 PASS | Book 2 stays; Book 1 unsearchable; summary row remains |
| Re-import | Same dataset id relinks the existing row | 2/2 PASS | Learned card visible again |
| Duplicate import | Identical archive is idempotent | 1/1 PASS | No second pack |
| Same-version update | 409, files and dataset intact, later update works | 1/1 PASS | 26 files unchanged; packs 2; dataset queryable |
| Update in place | 1.1.1 / 1.1.2 keep packs, progress and media | 3/3 PASS | Active version 1.1.2; media 206 |
| Interrupted response | No cancel/delete/discard claim; count not incremented | 2/2 PASS | Status log: “Connection interrupted…” → server confirmation; count stayed 2 |
| Interrupted response | Re-query reflects the committed import | 1/1 PASS | UI count 3, API 3 |
| Interrupted response | Test import removed cleanly | 1/1 PASS | Back to 2 packs and 2 pack directories |
| Pending outcome | Undecidable import shows “pending confirmation” + re-check | 1/1 PASS | Re-check button visible; count stayed 2; no cancellation wording |
| Pending outcome | Re-check resolves the server’s actual state | 1/1 PASS | Confirmed; UI count 3; API pack present |
| Pending outcome | Test import removed cleanly | 1/1 PASS | Back to 2 packs and 2 pack directories |
| Failure cleanup | Corrupt archive fails loudly, no residue | 1/1 PASS | “Import failed: not a readable ZIP archive…”; 2 packs; empty staging |
| Disable | Tools denied, shortcut hidden, files kept | 3/3 PASS | `EXTENSION_DISABLED`; card absent; 2 pack rows |
| Enable again | Executors and Tools shortcut return | 2/2 PASS | `search_words` returns items; one card |
| Isolation | Second user sees nothing | 2/2 PASS | No install, packs, media or progress; admin token refused |
| Uninstall | Files and pack rows removed, progress retained | 5/5 PASS | Install 404, dirs gone, 0 pack rows, 7 storage rows kept; re-import relinks |
| Final state | Demo plus two Books mounted and searchable | 1/1 PASS | `['vocab4k-book-1', 'vocab4k-book-2']` |

## Host changes made under this authorization

- Generic extension install lifecycle: manifest validation, per-user version
  directories, permissions, enable/disable, uninstall, asset signing.
- Data Pack platform: separate archive limits, pack storage outside the version
  directory, dataset merge with first-wins `primary_key` dedup, `_dataset_id` /
  `_origin` annotations, pack-aware media routing, declarative executors and pack
  progress identity.
- B2 shortcut rendering: enabled extensions contribute one card to More → Tools; the
  More page keeps the `Extensions` management tab (`tools / skills / connectors /
  extensions`).
- Per-request extension tool visibility: the API installs a `ContextVar` scope for the
  caller; catalog, tool search, prompt and execution guard consult it; entry inventory
  excludes extension tools; a disabled extension is denied even through a stale mount.
- Bridge: the SDK is host-served, never packaged. The host now returns the HTTP status
  with a failed call so a frame can distinguish a server verdict from a lost connection.

## Defects found and fixed during acceptance

1. **Same-version update destroyed the installed version.** The target directory was
   assigned before the conflict checks, so the cleanup path deleted a directory that
   already belonged to the installed version. Fixed by assigning the target only after
   every conflict check and by removing only a directory this operation promoted.
   Regression tests: the refused update keeps every file byte-for-byte and the dataset
   queryable, a later legal update succeeds, and cleanup never removes a directory
   another operation promoted.
2. **Duplicated pack rows after import.** Two overlapping refreshes each cleared before
   awaiting the list, then both appended. Fixed with a generation guard and by clearing
   immediately before painting.
3. **A server verdict was indistinguishable from a lost connection.** The bridge dropped
   the HTTP status, so every failed import fell into the “pending confirmation” path.
   The host now forwards the status and the SDK copies it; the extension also treats an
   `HTTP_<code>` error code as a server verdict for older hosts.

## Accepted limitations

- **No byte-level upload progress.** The renderer's `XMLHttpRequest` upload listeners
  never fire in this Electron runtime, and the server does not publish validation
  progress. The UI shows an indeterminate bar and an explicit waiting sentence; it never
  fabricates a percentage.
- **No reliable server-side mid-import cancellation.** `xhr.send` has no cancellable
  pre-send window, and the API has no cancellation endpoint that stops an import in
  progress. The UI therefore exposes no cancel control. The bridge still has a
  `datapacks.cancel` method, documented as “stop waiting, not stop the server”, and the
  extension does not use it to claim a cancellation.
- **Concurrent same-version installs have no cross-process lock.** Safety rests on
  `os.replace` refusing an existing destination and on cleaning up only the directory
  this operation created. A losing concurrent install may surface an archive/OS error
  instead of a clean 409; this was not expanded during acceptance.

## Not verified

- Model-driven tool discovery and selection in a real Local Agent turn. The four tools
  were executed through the same executor path the Agent uses, with the extension page
  closed, but no paid model turn was run.
- `agent.chat` or any page-level model answer. It is not implemented; AI Practice hands
  a fenced context block to the open chat.
- An import interrupted by an API restart rather than a dropped response.
- The full course at a scale beyond the six 600-record packs (each pack remains inside
  the 5,000-entry Data Pack limit).

## Unrelated historical failures

Three pre-existing pytest failures were observed while establishing the baseline and
were not caused by, and are not fixed by, this work: two Notes residence-count
assertions and one Web Assistant schema-size bound. The feature test batches listed
below pass independently of them.

## Reproduction

```bash
# package and validate
python scripts/validate_extension.py --project vocab4k-ai
python scripts/package_extension.py --project vocab4k-ai --force

# extension unit tests
node --test extensions/vocab4k-ai/tests/scheduler.test.mjs

# real-machine acceptance (external host harness; run from the Delveta repository root
# with the desktop and API running)
.venv/Scripts/python.exe .tmp/datapack_acceptance.py
```
