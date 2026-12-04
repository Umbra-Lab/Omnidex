# Make thumbnail derivatives

`scripts/thumb-derivatives/derive.py` writes a bounded copy of every pack thumbnail, with a manifest, so an image embedding job reads small, uniform files and never the originals.

## Before you start

Install Pillow:

```bash
pip install pillow
```

The script reads local thumbnail files only. A pack without one is counted as `no thumbnail`; `pnpm extract-thumbs` fills those in and writes to the library database.

## Run it

```bash
python scripts/thumb-derivatives/derive.py
```

```
...\omnidex\derivatives\thumbs-512: made 831, kept 0, no thumbnail 4957, failed 1, removed 0
```

The copies and `manifest.jsonl` go to `derivatives/thumbs-512/` beside the database. Each copy is an RGB JPEG whose longest side is at most 512 px; smaller images keep their size, and transparency is flattened onto mid-grey. The database is opened read-only.

Run it again at any time. It makes the missing copies, replaces those whose source changed and deletes copies no asset uses.

## Options

| Option | Default | Sets |
|---|---|---|
| `--db` | `ORACLE_DB`, then `%APPDATA%/omnidex/omnidex.db` | The library database |
| `--out` | `derivatives/thumbs-<size>` beside the database | Where the copies go |
| `--size` | `512` | Longest side in pixels |
| `--limit` | none | Stop after this many assets, and delete nothing |
| `--limit-mb` | `3072` | Memory ceiling |
| `--exclude` | `ORACLE_EXCLUDE`, then `telegram` | Paths and scan locations to leave out, as for [the Oracle](../subsystems/oracle-mcp.md) |

## If the run is killed

A second process watches the run and ends it when its memory passes `--limit-mb`. The reason is written to `watchdog.log` in the output folder. Images over 100 million pixels are refused before they are decoded and listed in the output.

## Check what you got

Open a few copies before you embed them. An extracted thumbnail shows one file from the pack, which can be a sound waveform or a material sphere and not the pack itself.

## Test it

```bash
python -m unittest discover -s scripts/thumb-derivatives/tests
```
