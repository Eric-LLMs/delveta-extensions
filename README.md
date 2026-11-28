# delveta-extensions

Independent Tier 1 extension projects for the Delveta host, plus the repository tooling
that discovers, validates and packages them.

Each directory under `extensions/` is a self-contained project: its own source, UI,
business logic, default data, dependencies, build, tests, version and release artifact.
Changing or releasing one project never touches another.

## Projects

| Project | Purpose | Version | Status | Directory | Download |
| --- | --- | --- | --- | --- | --- |
| Vocabulary 4K (`vocab4k-ai`) | Vocabulary study workspace with spaced review, built-in demo cards, and six courses delivered as Data Packs | 1.7.0 | stable | [extensions/vocab4k-ai](extensions/vocab4k-ai/) | [vocab4k-ai-1.7.0.zip](https://github.com/Eric-LLMs/delveta-extensions/releases/download/v1.7.0/vocab4k-ai-1.7.0.zip) |

`vocab4k-ai` is the folder name used for selection; the installed identity is the
`id` declared in its manifest. See
[Repository Guide](docs/REPOSITORY_GUIDE.md#project-slug-and-runtime-identity).

> **Importing is not the same as enabling.** An imported package is only installed. It
> stays inactive, does not appear under **Agents → Extensions**, and cannot be opened
> until the user completes this flow:
>
> **Import → Grant permissions → Enable → Open**
>
> In **More → Extensions**, an imported package shows **Needs approval** and a
> **Grant permissions** button. After approval, click **Enable**; the Agents panel and
> contributed Tools shortcuts only list enabled extensions. If Agents says
> "No enabled extensions", the package is installed but still waiting for approval or
> enablement.

## Artifacts

| Artifact | Contains | Built into | Lifecycle |
| --- | --- | --- | --- |
| **Extension Package** | code, UI, `manifest.json`, small default dataset | `dist/<slug>/<slug>-<version>.zip` | installed, updated and uninstalled per user |
| **Data Pack** | one dataset instance plus its media, no code | `dist/<slug>/packs/*.zip` | imported and removed by the user at runtime |

The two have separate size limits. A course or corpus belongs in a Data Pack, not in the
install package.

## Select, validate, package

Discovery is filesystem-driven; no project is hard-coded in the tooling.

```bash
python scripts/list_extensions.py

python scripts/validate_extension.py --project vocab4k-ai
python scripts/package_extension.py --project vocab4k-ai
```

- a command with no selection refuses to run and prints the available projects;
- `--project <slug>` operates on that project only;
- an unknown slug fails and lists the valid ones;
- `--all` is an explicit batch mode and cannot be combined with `--out` or `--report`.

The package lands at `dist/vocab4k-ai/vocab4k-ai-1.7.0.zip`. Older versions of the same
project are preserved, and no other project's files are read or written.

## Install

1. Open the Delveta desktop **More → Extensions** surface.
2. Choose **Choose ZIP** and pick `dist/<slug>/<slug>-<version>.zip` (or **Choose folder**
   while developing). The desktop installs the package on this computer and registers
   only its manifest metadata with the account; the archive is not uploaded. The card
   appears as **Needs approval**.
3. Click **Grant permissions** and approve the permissions the manifest declares.
4. Click **Enable**. The badge changes to **Enabled**.
5. Click **Open**, or use the shortcut the extension contributes under **Agents** / **Tools**.

Installing grants nothing and does not activate the extension. Only after steps 3 and 4
does it appear in **Agents → Extensions** and become openable. An update keeps grants,
Storage and imported Data Packs.

The install package contains code, UI and a small demo dataset. Full course content is
distributed separately as Data Packs: import the pack ZIPs from the extension's pack
manager after enabling it. Without Data Packs the extension still opens, but shows only
the demo data.

A package that declares `local_data.read` can also read a course folder you keep on
this computer. In the extension's settings, **Choose folder** opens the native picker;
the desktop stores the grant for this computer and serves the folder through the
extension's own origin. The word database, images and audio stay on the device, while
favourites and progress still use the account. A new computer has no grant, so the
folder must be chosen again there.

A package that also declares `local_data.write` may store images the user saves next
to that folder, as `saved-*` files beside the packaged media. Writes are limited to
that name pattern, to existing folders, and to bounded raster images, so packaged
media can never be replaced.

## Documentation

| Document | Covers |
| --- | --- |
| [Repository Guide](docs/REPOSITORY_GUIDE.md) | project layout, slug vs runtime identity, selection, output, Git policy |
| [Extension Development](docs/EXTENSION_DEVELOPMENT.md) | creating a project, its own stack and build hook, release checklist |
| [Host API Reference](docs/HOST_API_REFERENCE.md) | manifest, iframe isolation, Bridge SDK, Storage, Agent tools, assets, permissions, compatibility |
| [Data Pack Guide](docs/DATAPACK_GUIDE.md) | dataset declarations, pack format, import and merge rules |

Per-project documentation lives with the project, starting at its `README.md`.
