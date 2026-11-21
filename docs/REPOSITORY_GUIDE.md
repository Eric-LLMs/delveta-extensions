# Repository Guide

This repository is a collection of **independent extension projects**. It is not one
application with several modules. Each project owns its source, UI, business logic,
data, dependencies, frontend stack, build, tests, version and release ZIP.

## Layout

```text
README.md                     repository entry point and project list
docs/                         repository-wide development and host documentation
  REPOSITORY_GUIDE.md         this document
  EXTENSION_DEVELOPMENT.md    authoring workflow for one project
  HOST_API_REFERENCE.md       the Delveta host contract
  DATAPACK_GUIDE.md           the Data Pack format
extensions/                   one directory per independent project
  <project-slug>/
    manifest.json             host manifest (required)
    README.md                 project documentation
    CHANGELOG.md              project change history
    ...                       the project's own source tree
scripts/                      repository-level discovery, validation and packaging
tests/                        tests for the repository tooling
dist/                         build output only; never source
```

Each project may organize its own tree any way its technology requires. A React project
may carry `package.json`, a plain HTML project may carry nothing beyond its assets. The
repository imposes no shared internal structure and no shared build implementation.

## Project slug and runtime identity

Two names exist and they mean different things:

| Name | Chosen by | Used for |
| --- | --- | --- |
| **Project slug** | the repository author (directory name under `extensions/`) | selecting, validating and packaging a project in this repository |
| **Runtime identity** (`manifest.json#id`) | the extension author, declared in the manifest | install identity on the host: install, update matching, tool names, `ext://` origin |

The host does **not** generate an extension id. It reads `manifest.json#id` and uses that
value as the install identity. Therefore:

- the slug and the manifest id may differ (for example a directory
  `research-assistant` may declare `"id": "delveta.research-assistant"`);
- changing `manifest.json#id` creates a different install; it is not an update;
- do not assign a runtime id from a future host, and do not rename a project directory
  expecting the installed extension to follow. Directory renames are repository-only.

`id` must match `^[a-z0-9][a-z0-9._-]{1,62}$` and should be treated as immutable once
published.

## Project independence

Each project must be releasable on its own:

- no project imports source, data or build configuration from another project;
- one project's build, test or release never runs another project's code;
- dependencies live inside the project that needs them;
- default data and media that the package must ship live with the project;
- large user data is a Data Pack, not part of the install package;
- project documentation lives in the project directory.

Repository-level scripts may discover and invoke projects, but they never become a
runtime dependency of a project, and they never merge project trees.

## Selecting and building one project

Discovery is filesystem-driven. There is no hard-coded project list.

```bash
python scripts/list_extensions.py
```

Validate exactly one project:

```bash
python scripts/validate_extension.py --project vocab4k-ai
```

Package exactly one project:

```bash
python scripts/package_extension.py --project vocab4k-ai
```

Rules enforced by the commands:

- a command with no selection **refuses to run** and prints the available projects;
- `--project <slug>` operates on that project only;
- an unknown slug fails with an explicit error and the available project list;
- `--all` is the only batch mode and must be requested explicitly;
- `--out` and `--report` apply to a single project and are rejected with `--all`.

Output layout:

```text
dist/
  <project-slug>/
    <project-slug>-<version>.zip       install package
    packs/                             optional project Data Packs
```

The version comes from the selected project's `manifest.json`. Because the version is
part of the filename, several versions of one project can coexist; packaging one project
never writes into another project's directory.

### Project build hook

Packaging runs a project's build step **before** validating its runtime files. A project
may provide a `build.py` at its root; the packager runs it with the project directory as
the working directory. The hook is optional and project-owned: it may call a bundler, a
compiler, a generator, or do nothing.

```text
extensions/<project-slug>/build.py    optional, source-side only
```

`build.py` is never included in the install ZIP. A failing hook aborts packaging before
any archive is written.

## What belongs in an install package

The packager ships every file under the project except source-side directories and
project metadata:

| Excluded | Why |
| --- | --- |
| `tests/`, `test/`, `tools/`, `docs/` | development-only |
| `build/`, `dist/`, `.tmp/` | generated output |
| `.venv/`, `venv/`, `node_modules/`, `__pycache__/` | dependencies and caches |
| `.git/`, `.hg/`, `.svn/` | version control |
| root `README.md`, `CHANGELOG.md`, `build.py` | repository metadata and the build hook |
| `packs/` | reserved for the host's user-imported Data Packs |

Small default data and media that the extension needs at first launch **must** be
tracked in the project. Large course/corpus content belongs in Data Packs, which are
built and versioned by the project itself and are never embedded in the install package.

## Git and resource policy

Tracked:

- all project source, UI, configuration and tests;
- small default datasets and the media they reference;
- repository and project documentation;
- the repository tooling and its tests.

Ignored:

- `dist/` (all generated install and Data Pack archives);
- `.tmp/` and other scratch directories;
- dependency directories and language caches;
- generated build directories such as a project's `build/`;
- raw source archives (`*.apkg`) and full-course media that are converted into packs;
- logs and editor/OS noise.

The repository must remain buildable from a clean clone: if packaging needs a default
file, that file is tracked.

## Testing

Repository tooling:

```bash
python -m unittest discover -s tests -v
```

A project's own tests run from its own directory with its own runner. The repository does
not impose a language or test framework. A project may also expose a test command in its
README so its results are reproducible.

## Documentation boundary

- Root `README.md` is a repository index: what this repository is, which projects exist,
  and how to select, build and install one.
- `docs/` describes only repository-wide rules and the host contract.
- `extensions/<slug>/README.md` describes that project's features, stack, commands and
  compatibility.
- `extensions/<slug>/CHANGELOG.md` records that project's versions.
- Project-specific reports belong under `extensions/<slug>/docs/`.

Do not describe one extension's business model (its words, books, review algorithm, and
so on) as a general extension rule.
