# delveta-extensions

Extension packages and runtime Data Packs for the Delveta Extensions Framework.

The framework distinguishes two artifacts:

| Artifact | Contains | Intake |
| --- | --- | --- |
| **Extension Package** | code, UI, `manifest.json`, small default dataset | one ZIP installed once per user |
| **Data Pack** | one dataset instance plus media, no code | one ZIP per dataset, imported at runtime |

Data Packs are described in
[docs/EXTENSIONS_DATAPACK_FORMAT.md](docs/EXTENSIONS_DATAPACK_FORMAT.md); the authoring
surface is in [docs/EXTENSIONS_DEVELOPER_GUIDE.md](docs/EXTENSIONS_DEVELOPER_GUIDE.md).

## Layout

```
docs/                    platform and authoring documentation
scripts/                 generic validate/package helpers and the course converter
extensions/vocab4k-ai/   lightweight extension package (UI + five demo words)
dist/                    build output: vocab4k-ai.zip and dist/packs/vocab4k-book-*.zip
```

## Build

```bash
# extension package
python scripts/validate_extension.py extensions/vocab4k-ai
python scripts/package_extension.py extensions/vocab4k-ai --out dist/vocab4k-ai.zip

# a Data Pack (directory -> validated zip)
python scripts/package_datapack.py path/to/staged-pack --out dist/packs/my-pack.zip \
  --dataset words --dataset-id my-pack --title "My Pack" --primary-key word_id
python scripts/validate_datapack.py dist/packs/my-pack.zip --primary-key word_id
```

## vocab4k-ai

`extensions/vocab4k-ai` ships the interface, the study/review scheduling, and five
built-in demo words. The six course Books are distributed separately as Data Packs.

Regenerate the demo data and all six packs from the source course archive:

```bash
python extensions/vocab4k-ai/tools/convert_course.py \
  --source "path/to/course.zip"
```

The converter writes the demo dataset and media into the extension source, the six packs
into `dist/packs/`, and per-book measurements into `docs/CONVERSION_REPORT.md`.
