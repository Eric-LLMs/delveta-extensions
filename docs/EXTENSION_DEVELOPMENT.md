# Extension Development

This document describes how to develop one extension project in this repository. The
host contract itself is in [HOST_API_REFERENCE.md](HOST_API_REFERENCE.md); Data Pack
content is in [DATAPACK_GUIDE.md](DATAPACK_GUIDE.md).

## 1. Create a project

Create a directory under `extensions/` whose name is the **project slug**. The slug is a
repository identifier; the installed extension identity is the `id` field inside the
manifest (see [REPOSITORY_GUIDE.md](REPOSITORY_GUIDE.md)).

Minimal project:

```text
extensions/my-extension/
  manifest.json
  README.md
  CHANGELOG.md
  index.html
  app.js
  styles.css
```

```json
{
  "manifest_version": 1,
  "runtime_tier": 1,
  "host_api_version": "1.0",
  "id": "my-extension",
  "name": "My Extension",
  "version": "0.1.0",
  "entry": "index.html",
  "permissions": []
}
```

The manifest must satisfy the host rules in
[HOST_API_REFERENCE.md](HOST_API_REFERENCE.md#2-manifest-reference). The repository
tooling validates it before packaging.

## 2. Choose your own stack

A project may use plain HTML/CSS/JS, React, Vue, Svelte, a bundler, or anything else the
host's sandbox can run. The host loads the packaged entry document inside an isolated
`ext://` frame and exposes only the Bridge SDK.

Consequences:

- there is no shared repository build; each project owns its toolchain and lockfiles;
- dependencies stay inside the project and are ignored by version control when they are
  install output;
- if the project needs a build step, add `build.py` at its root. The packager runs it
  before validation, with the project directory as the working directory:

  ```python
  # extensions/my-extension/build.py
  import subprocess, sys
  subprocess.run(["npm", "ci"], check=True)
  subprocess.run(["npm", "run", "build"], check=True)
  ```

  How the build writes its output is entirely up to the project. Because `build.py` runs
  before packaging, the files it generates in the project tree are the files that get
  validated and zipped.

- `build.py` is source-side only and never ships in the ZIP.

## 3. Use only the host contract

The frame reaches the host through the Bridge SDK served by the host:

```html
<script src="sdk/delveta-extension.js" defer></script>
```

Do not bundle or ship your own copy of the SDK. Available surfaces:

- `window.delveta.ready` / `onReady` / `info`;
- Storage collections declared in `data_schema`;
- `agent.setContext` for one-turn Agent context;
- `assets.sign` / `assets.url` for packaged and Data Pack media;
- `datapacks.list` / `import` / `remove`;
- declarative `agent_tools` executed by the host.

Anything not documented in [HOST_API_REFERENCE.md](HOST_API_REFERENCE.md) is not part of
the contract.

## 4. Default data versus Data Packs

An install package should stay small. It may ship a small default dataset and the media
that dataset references. User content arrives later as Data Packs:

| Artifact | Built by | Ships in the install ZIP | Lifecycle |
| --- | --- | --- | --- |
| Extension package | this repository's packager | yes | install / update / uninstall |
| Data Pack | the project's own tooling | no | imported and deleted by the user at runtime |

For a dataset with both a packaged default and user packs, declare it under `datasets`
and set `packs.enabled: true`. The host merges the default first, then packs in import
order, de-duplicating on the declared primary key. See
[DATAPACK_GUIDE.md](DATAPACK_GUIDE.md).

Never solve a large corpus by embedding it in the install package: install-package and
Data Pack limits are deliberately separate.

## 5. Validate, package, install

Always select one project explicitly:

```bash
python scripts/list_extensions.py
python scripts/validate_extension.py --project my-extension
python scripts/package_extension.py --project my-extension
```

The package is written to:

```text
dist/my-extension/my-extension-0.1.0.zip
```

Install it through the Delveta desktop **More → Extensions** surface (or the equivalent
`POST /extensions/import` request). After install:

1. grant the permissions the manifest declares;
2. enable the extension;
3. open it from the Extensions surface or the shortcut it contributes.

Installing grants nothing; enabling requires every declared permission.

To develop the frame, open DevTools. The extension is an out-of-process iframe, so it
appears as its own target (`/json/list`, type `iframe`), not inside the workbench page.

## 6. Update and release

1. Change only this project's source.
2. Decide whether the manifest identity (`id`) stays the same. It must stay the same for
   an update; changing it is a different install.
3. Bump `version` in `manifest.json`.
4. Run the project's tests.
5. Package only this project:

   ```bash
   python scripts/package_extension.py --project my-extension
   ```

6. Install the new ZIP through the host's update path. Grants, Storage and Data Packs are
   preserved by the host.

Older versioned ZIPs in `dist/my-extension/` are not overwritten by a new version, so a
rollback artifact remains available.

## 7. Adding a project without touching existing ones

A new project requires no change to another project:

- add `extensions/<new-slug>/` with its own manifest, source, README and CHANGELOG;
- add a root README row describing it;
- run `python scripts/list_extensions.py` to confirm discovery;
- validate and package it with `--project <new-slug>`.

Do not modify repository scripts to register a project. Do not import another project's
modules, copy its dependencies into a shared location, or make its build depend on a
sibling. The tooling discovers directories; the projects stay independent.

## 8. Checklist before release

- [ ] `manifest.json#id` is the intended runtime identity and has not changed accidentally.
- [ ] `version` is bumped and semantic.
- [ ] The project builds from a clean checkout of its own files.
- [ ] `python scripts/validate_extension.py --project <slug>` passes.
- [ ] The packaged ZIP contains no tests, tools, docs, build hook or other project.
- [ ] Default data and media referenced by the manifest are tracked in the repository.
- [ ] Large content is delivered as Data Packs under `dist/<slug>/packs/`.
- [ ] The project README and CHANGELOG describe this version.
