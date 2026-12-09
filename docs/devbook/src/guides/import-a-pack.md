# Import a pack into a project

`scripts/import-pack/import-pack.mjs` carries out the plan that the Oracle's `plan_import` makes: it copies an owned pack into an Unreal project and leaves a receipt that can undo the copy. It never overwrites a file and never writes into the library.

## Before you start

- Find the asset id with the Oracle's `search_assets` ([The oracle MCP server](../subsystems/oracle-mcp.md)).
- Close the Unreal editor if it has the target project open.
- The script reads the same settings as the Oracle: `ORACLE_DB`, `ORACLE_EXCLUDE` and `ORACLE_ENGINE_ROOT`.

## 1. Read the plan

```bash
node scripts/import-pack/import-pack.mjs --id 1234 --project D:/Games/Mine/Mine.uproject
```

This prints the plan, changes nothing, and ends with what the copy would move and how to apply it:

```
Would copy 443 file(s), 812.4 MB; 0 identical file(s) are already there.
Plan digest: 3f9c2a7be01d4c55
To apply: --apply --plan 3f9c2a7be01d4c55 --accept ownership-not-recorded
```

Read every warning. Add `--scope pack` to plan the whole pack when the asset is indexed at a subfolder of it.

## 2. Apply it

```bash
node scripts/import-pack/import-pack.mjs --id 1234 --project D:/Games/Mine/Mine.uproject \
  --apply --plan 3f9c2a7be01d4c55 --accept ownership-not-recorded
```

The script plans again and copies only if all of these hold:

| Check | Why |
|---|---|
| The plan is not `blocked` | A blocked plan would overwrite, load in the wrong engine or land in the wrong place |
| `--plan` names the plan's digest | What is copied is what you read. The digest covers the plan and the size and date of every source file, so a pack or project that changed gives another one |
| `--accept` names every warning code in the plan | Each warning is a decision, such as shipping a pack with no ownership record |
| No destination file differs from the pack's | Identical files are skipped; a different one, or a link standing in a file's place, stops the run before anything is copied |
| Every destination is really inside the project | A folder under `Content` can be a link to somewhere else, the library included |
| No Unreal editor has the project open | The editor holds assets in memory and would not see the new files cleanly |
| The copy leaves `--reserve-gb` free (default 5) | A full disk mid-copy is the worst time to find out |

## 3. Finish in the editor

The script prints what is left: fix up redirectors, resave for the project's engine version, and read the output log. It does not start the editor.

## Undo an import

```bash
node scripts/import-pack/import-pack.mjs --undo "D:/Games/Mine/Saved/OmnidexImports/2026-12-08T21-40-00-000Z-asset-1234.json"
```

Undo removes each file the run copied, if it still equals its source in the library, then the folders the run made. A file you changed since stays and is listed, and so does every file when the library is not attached, because there is nothing to compare with. Close the editor first: undo checks for it as an import does.

A receipt is only a file, so undo does not trust it. Every path in it must lie in the `Content` or `Plugins` folder of a project that exists, and the sizes and dates it records count for nothing.

## If a run fails

A copy that fails partway is rolled back: the files it wrote are removed and the receipt says `rolled-back`. If a file could not be removed, the message says so, and `--undo` on the receipt tries again.

If the process itself is killed, the receipt still says `started`. Beside it is a journal (`<receipt>.journal`) that records each file as the run began and finished it. `--undo` removes the files the journal shows as finished and the one it shows as begun, and leaves every other file alone, including one a later run put at a planned path.

## Options

| Option | Default | Sets |
|---|---|---|
| `--scope` | `indexed` | `indexed` or `pack`, as for `plan_import` |
| `--receipt` | `Saved/OmnidexImports/<time>-asset-<id>.json` in the project | Where the receipt goes |
| `--reserve-gb` | `5` | Free space to keep on the project's disk |
| `--limit-mb` | `1024` | Memory ceiling; passing it rolls the run back |
| `--editor-is-closed` | off | Skips the editor check, for a machine where running programs cannot be listed |
| `--json` | off | One JSON object on stdout in place of text |

Exit code 0 means done, 2 means refused before any write, and 1 means a copy failed and was rolled back.

## Test it

```bash
pnpm exec vitest run electron/main/scanner/__tests__/import-pack.test.ts
```
