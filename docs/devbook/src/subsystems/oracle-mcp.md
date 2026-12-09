# The oracle MCP server

`scripts/oracle-mcp/server.mjs` is Omnidex's MCP server. It exposes the library over the Model Context Protocol, so an AI assistant can search what your courses actually say, find what you already own and plan how to bring a pack into a project.

It is a standalone stdio server speaking newline-delimited JSON-RPC. It opens the database **read-only** through `node:sqlite`, so it needs no build step and cannot corrupt anything.

## The tools

| Tool | Answers |
|---|---|
| `search_transcripts` | "Where does anyone explain X?" — BM25 over every cue, returns course, lesson, timestamp |
| `search_lessons` | "Is X taught anywhere?" — matches lesson **titles**, ANDed as substrings |
| `get_context` | "What was said around that timestamp?" — cues in a window |
| `get_course_arc` | "What does this section build, start to finish?" — one section's lessons in teaching order, a transcript id for each, and the other files shipped with it |
| `list_courses` | What is in the library, with video counts and hours |
| `search_assets` | "Do I already own something for this?" — packs and indexed DCC files, BM25 over `assets_fts`, optionally one asset type or ecosystem. Each hit carries the id the next two tools take |
| `get_pack` | "What exactly is this pack?" — path, kind on disk, the `/Game` folders its files expect, engine versions saved and listed, size, listing, Fab ownership record, whether the listing suggests a newer version |
| `plan_import` | "How do I get it into this project?" — copy operations, conflicts, missing references and plugins, ordered steps, and `ready`, `review` or `blocked`. `scope` chooses the indexed folder (default) or the whole pack |
| `unity_projects` | Which Unity projects and packages are indexed: Editor version, render pipeline, packages, counts by kind, and each package's Asset Store id, title, publisher and version when its file carries them, and how many references point outside it (into which Unity packages, and how many are not found) |
| `unity_find_asset` | "Where is the ship prefab?" — path words ANDed, optional kind and project filters, returns GUIDs |
| `unity_dependencies` | "What breaks if I change this?" — what an asset uses and what uses it, from GUID references. A GUID in a Unity package (URP, uGUI, …) is shown as that package and path rather than as missing |
| `unity_scene_outline` | "What is in this scene?" — root GameObjects, components, scripts, prefab variant parent |
| `docs_search` | "What do the official docs say about X?" — sections of the local vendor docs mirror, with citations. Only docs for the installed version are searched unless `version` or `all_versions` is given |
| `docs_outline` | The heading tree of one mirrored page, with section sizes |
| `docs_read` | A whole page or section, in chunks of about 20,000 characters that report `has_more` and `next_offset` |
| `docs_verify` | Whether a cited `path#anchor@version` and quote really exist in the mirror |
| `docs_versions` | Which docs versions are mirrored, and whether they match the installed apps |

DCC results include the file kind, ecosystem and path. Search covers the filename and path as well as the ecosystem and kind. Archive results describe the archive itself; Oracle does not search inside it.

The Unity tools read the tables a Unity location fills (see [The scanner](scanner.md)). They live in `scripts/oracle-mcp/unity-tools.mjs`. A database from before the Unity migration answers every Unity tool with a short "not indexed yet" message instead of an error. Dependencies come only from text-serialized assets: a binary-serialized file shows no references. A reference into one of Unity's own packages is named from `unity_known_guids` (a seed plus what scanned projects' `Library/PackageCache` taught); a reference into another indexed project or package names that container and marks it as not in this one; anything else prints as a bare GUID marked not found (missing, or from content not scanned). Counts of outside references are distinct GUIDs.

The three asset tools declare an output schema and return the same facts as `structuredContent`, so a caller does not parse text. Every tool is annotated read-only.

## How an import is planned

References between Unreal packages are paths, so a loose content folder works only at the `/Game/...` path its own files name. Library folders are often renamed, nested several levels deep, or indexed at a subfolder. `scripts/oracle-mcp/pack-layout.mjs` therefore reads the path from the files: each package lists its own name, and matching that against the file's location shows which folder on disk stands for which folder under `/Game`. `scripts/oracle-mcp/uasset.mjs` reads the name strings and the saved engine version from the front of each file, without the native addon.

From that, a plan states:

- **Where each folder goes**, including a sibling folder the files reference when the pack's own `Content` folder holds it. When the files in one folder disagree about its name, the larger group decides and the rest are reported as `odd-paths`.
- **How much is taken.** A plan covers the folder the asset is indexed at. Many assets are indexed at a subfolder of their pack; the plan then says `part-of-larger-pack`, places the folder where its path in the pack puts it, and lists references into the rest of the pack as missing. `scope: "pack"` plans the whole pack, but only when a sample of the files around the folder name the same root. A category folder that shares its name with a folder inside the pack fails that check, and the plan keeps to the indexed folder.
- **Whether the engine allows it.** A file saved by a newer engine than the project's `EngineAssociation` blocks the plan.
- **What would collide.** A destination file that differs from the pack's in size or modified time blocks the plan; one that matches in both is a warning. A destination path over 259 characters blocks it, and so does a target project inside a scan location: the library is never a destination.
- **What is not there.** `/Game` references found in neither the pack nor the project, plugin mounts found in neither the project nor the engine, and files that are not readable packages (an unfetched or damaged download).
- **Which route to take.** A content folder is copied, a project is migrated in its own engine version, a plugin goes into `Plugins/`, and a folder of FBX or glTF files is imported with Interchange.

A `blocked` plan carries no steps. The tool never copies anything: the caller runs the steps, or hands the copy to `scripts/import-pack/import-pack.mjs` ([Import a pack into a project](../guides/import-a-pack.md)). Paths in the steps are literal text, so the caller quotes them for its own shell.

```admonish warning title="Limits of a plan"
Only the first 256 KB of a package is read, and reading stops after 30 seconds: `checked.complete` says whether every file was read. A reference stored outside the name strings is not seen. Unreal stores a name ending in `_<number>` as the text before it plus the number, so a reference to `Camera` is taken as met by `Camera_12`; a missing numbered file beside a present one goes unreported. A listing's engine range does not prove that newer files exist, so `update` says `possible`, not `available`.
```

## What the asset tools leave out

`ORACLE_EXCLUDE` holds `;`-separated substrings. An asset whose path, or whose scan location's name or path, contains one is never returned by `search_assets`, `get_pack` or `plan_import`, and a plan never takes a folder whose path contains one. The default is `telegram`: files saved out of chat and file-sharing channels usually carry no licence. Set it to an empty string to offer everything, or add your own folders.

Omnidex holds no licence record for a folder on disk. `fab.inAccount` is `true` only when the pack matches a row of the synced Fab library; otherwise it is `null`, meaning unknown, and both `get_pack` and `plan_import` say so.

## Protocol

The server speaks two generations of MCP and picks one per request (`scripts/oracle-mcp/server.mjs`):

| Client opens with | Behaviour |
|---|---|
| `server/discover`, or any request whose `_meta` names a protocol version | Stateless 2026-07-28: version and client capabilities are checked on every request, results carry `resultType`, and discovery and the tool list carry cache hints |
| `initialize` | The 2025-11-25 or 2025-06-18 handshake |

## Why the docs tools read in chunks

Web fetch tools cut long pages off, or summarize them, without saying so. An agent then reasons from a fraction of the page. `docs_read` never summarizes. It returns chunks of about 20,000 characters, broken at a line end, with a header that gives the percentage read, `has_more` and `next_offset`, and it ends an unfinished chunk with an explicit instruction to keep reading.

`docs_verify` checks a citation against the stored text with a string match, ignoring whitespace, emphasis and link markup, without spending model tokens. Quotes shorter than 12 characters are refused, because they match almost anywhere. A match proves the words are in the docs, not that the agent drew the right conclusion from them.

The mirror lives in its own database, `docs.db`, built by `scripts/docs-mirror/docs_mirror.py` ([Mirror vendor docs for agents](../guides/mirror-vendor-docs.md)). The server opens it per call and closes it again, so the mirror can be rebuilt while the server runs. Until it is built, every docs tool answers with the command that builds it. The index tokenizes with `unicode61 tokenchars '_'` and no stemming, so API names such as `primitive_cube_add` match whole.

## How a query is matched

Transcript and asset searches are built in `scripts/oracle-mcp/search.mjs`. Each step runs only when the one before found fewer than five results, and each relaxation is named in a `Note:` line above the results so the agent knows what it is reading.

1. **Every word, required.** Words are quoted, so input is never FTS5 syntax. Asset and docs words also prefix-match (`"water"*`), like the app's search box. Common English words are left out of asset and docs searches when the query has other words, and never prefix-matched (`"a"*` matches nearly everything); asset searches also drop "pack" and "asset", which agents put around a name but few pack names contain. Results are then ordered best match first: rows holding every typed word whole (so "like a dragon" finds Like A Dragon Anim, and "do once" the Do Once node), then the real words whole, then partial words, because BM25 alone cannot tell "explosions" from "explosion1" once both match `"explos"*`. Transcript words do not prefix-match: spoken words are whole words, porter stemming already covers word forms, and a prefix over 4.6 million cues is expensive.
2. **Typo correction.** A word with no hits at all (four letters or more) is swapped for the nearest word in that index's own vocabulary, read through a TEMP `fts5vocab` table, which SQLite allows on a read-only connection. One edit is allowed under eight letters, two from eight up, and the candidate must share the first letter, so only one slice of the vocabulary is read. The vocabulary holds porter stems, so a correction is always searched as a prefix (`"databas"*`): searched exactly, porter would stem the stem again and match nothing. Words with digits are never corrected. When no word is close enough, the fallback is the longest stored stem the typed word starts with (at least four letters), because porter can cut far below what people type: "narrative" is stored as "narr", so "narrat" and "narraitve" both fall back to `"narr"*`. When the nearest word and the stem differ, both are searched (`("narat"* OR "narr"*)`), and a partial asset or docs word that hits something but leaves fewer than five results is widened to its stem the same way.
3. **Any of the words.** Transcripts and assets rerun with `OR` between the words (assets also try each neighbouring pair joined, so "world scape" finds WorldScape), common English and spoken filler words dropped (and skipped entirely if nothing else is left), ranked by BM25, which already puts rows holding more of the words first. A cue is one subtitle line, so a question like "how to add a ribbon renderer in niagara" never has every word in one cue.

Unreal pack names written in camelCase are one token to `unicode61`. The pack scanner writes a split copy (`Modular Sci Fi Corridor SciFi …`) into `scan_search_text`, the same column the DCC and Unity scanners fill, so the app's search box and the Oracle both find the pack by "corridor". Rows scanned before that are filled once at startup.

`ORACLE_SEARCH_LEGACY=1` turns all of this off (exact words, all required). It exists so the scoring script below can compare.

## Why both transcript and title search

They fail in opposite directions, which is the whole reason both exist.

**Transcripts miss titles.** Instructors do not say their own lesson titles out loud. A cue search for "outline effect theory" returns nothing while a sixteen-lesson module by that name sits in the library.

**Titles miss content.** A lesson called "Part 4" contains twenty minutes of specific technique that its name does not describe.

Titles are also *complete*: every video has one, including the ones with no transcript yet.

```admonish tip title="Ask about titles first"
When the question is "does my library cover X at all", `search_lessons` is the better first call. Use `search_transcripts` when the question is "where specifically is X explained".
```

## Read a section as an arc

A course section is a narrative. An intro lesson states the goal, the middle lessons build parts, a late one puts them together and the last ships the result. A flat list of titles loses that shape, and the shape is what shows which assets a section assumes you already have. `get_course_arc` (`scripts/oracle-mcp/course-arc.mjs`) returns it:

```
Complete VFX Niagara in Unreal Engine 5 — 16 - Fire Slash  (11 lessons, 1.3 h)
DIR: D:\Courses\...\16 - Fire Slash

   1. 001 Intro to fire slash                     0m  sub_id=321225  [FIRST — goal]
   ...
  11. 011 Adding glow effect and final touches   14m  sub_id=321255  [LAST — result]

COMPANION FILES (1):
  doc  Fire_Slash_Finished/Saved/AutoScreenshot.png
```

It adds two things title search does not have:

- **A transcript id per lesson.** `sub_id` goes straight into `get_context`, so one particular lesson can be read. A subtitle is matched to its video by file name (`lesson.mp4.srt`, `lesson.srt` and `lesson.en_US.vtt` all belong to `lesson.mp4`), not by position, because lessons without a leading number share one sort position.
- **Whether the creator shipped anything.** Companion files are the indexed files under the section that are not its lessons. `.uproject` and `.uasset` files are not indexed, so a listed folder is a pointer: look in `DIR:` for the rest.

A section is a folder of lessons. When the text matches several, the tool lists them and asks for more of the name or a `course`; it never guesses.

```admonish tip title="Read the ends first"
Call `get_course_arc`, then `get_context` on the first and last lessons, before the middle ones. From those two, write down every mesh, rig, animation and texture the section assumes exists. Most sections ship no files, so those inputs have to be built or found first.
```

## Configure it

Register it with Claude Code:

```bash
claude mcp add omnidex-oracle -- node <repo>/scripts/oracle-mcp/server.mjs
```

Any other MCP client takes the same command:

```json
{
  "mcpServers": {
    "omnidex-oracle": {
      "command": "node",
      "args": ["C:/Users/you/Desktop/Omnidex/scripts/oracle-mcp/server.mjs"],
      "env": { "ORACLE_DB": "C:/Users/you/AppData/Roaming/omnidex/omnidex.db" }
    }
  }
}
```

| Variable | Default | Sets |
|---|---|---|
| `ORACLE_DB` | `%APPDATA%/omnidex/omnidex.db` | The library database |
| `ORACLE_DOCS_DB` | `docs-mirror/docs.db` beside the library database | The vendor docs mirror |
| `ORACLE_EXCLUDE` | `telegram` | Paths and scan locations the asset tools leave out |
| `ORACLE_ENGINE_ROOT` | `%ProgramFiles%/Epic Games` | The folder holding the `UE_x.y` installs, used to find engine plugins and the resave tool |

## Verify it

The asset tools and both protocol generations are covered by the vitest suite, which builds its own library, database and projects:

```bash
pnpm exec vitest run electron/main/scanner/__tests__/oracle-assets.test.ts
```

The scripts below run by hand. Start with the self-check against your own library:

```bash
node scripts/oracle-mcp/server.test.mjs
```

```
OK — 115 courses, search 2ms, context 1ms
```

```bash
node scripts/oracle-mcp/docs-tools.test.mjs
```

The docs-tools check builds a small mirror with the real Python indexer and exercises every `docs_*` tool, including reading a long page back in full across chunks.

```bash
node scripts/oracle-mcp/server-search.test.mjs
```

The search check builds a throwaway library DB, so it needs no real library. It pins `search_lessons` (every term applied in SQL, literal `%`/`_`, case-insensitive non-ASCII titles), `limit` clamping on every tool, and the `-32700` reply to a malformed JSON line.

The self-check drives the real protocol against the live database: initialize, `tools/list`, a search, a `get_context` derived from that search's own result, and a set of malformed-input cases.

```admonish note title="Assert names, not counts"
The tools test asserts the sorted **list of tool names**, not `tools.length`. A bare length check fails on every addition while saying nothing about what is missing, and passes if one tool is swapped for another.
```

### Score search quality

```bash
node scripts/oracle-mcp/golden.mjs [golden.json] [path-to-omnidex.db]
```

Runs a list of real queries with known answers through the server twice, legacy and current, and prints hit@5 per tool. The list names your own packs and courses, so it lives next to the library as `oracle-golden.json`, not in the repo; start from `scripts/oracle-mcp/golden.example.json`, or generate one with `node scripts/oracle-mcp/golden-gen.mjs`. The generator picks the most-rated packs you own and writes the queries that used to fail for each (a word hidden in a joined-up name, the start of a word, a swapped-letter typo, a question), plus questions built from real transcript cues. It only tests those failure modes, so add real queries as you hit misses. Each entry is a tool, a query, and a case-insensitive substring one of the top five results must contain. Run it before and after any change to matching or ranking.

## Performance

`get_context` used to take 650 ms to 5.6 seconds. `file_id` lived on the FTS5 table as an `UNINDEXED` column, so filtering by it scanned all 4.6 million cues.

After moving cues into a real indexed table it is **about 1 ms**. See [The database](database.md#why-the-cues-moved-out-of-the-virtual-table).

## Design constraints

**Read-only, always.** The server opens the database with `readOnly: true`. An assistant should never be able to mutate the library through it.

**Clamp every input.** A negative or zero `limit` clamps to 1 rather than becoming unlimited, a fractional one truncates, and a non-numeric one falls back to the default. FTS5 columns have no type affinity, so string ids are coerced before use.

**Never crash on bad input.** A raw `null` line must not kill the process; unknown tools return a protocol error (`-32602`); a missing required argument returns a message explaining what was expected. All of these are pinned by the self-check.

**Never ship a number you have not verified.** An earlier version reported a cue count per lesson that was always `0`, because it counted transcript rows keyed on the *video's* id while cues key to the *subtitle* file. The field was removed rather than shipped wrong.

## Next steps

- [Learn: courses and transcripts](learn.md) — where the cues come from
- [The database](database.md) — the index the oracle reads
- [Mirror vendor docs for agents](../guides/mirror-vendor-docs.md) — build `docs.db`
