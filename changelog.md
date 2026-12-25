# Changelog

All notable changes to Omnidex are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Omnidex is an Electron 41 + React 19 desktop app for organizing local Unreal
Engine assets. The renderer talks to the Electron main process over tRPC v11
(via electron-trpc, serialized with superjson). Data lives in a local
better-sqlite3 database with raw `.up.sql` migrations, and a Rust napi-rs addon
(`@omnidex/uasset`) parses `.uasset`/`.umap` files and extracts thumbnails.

## [Unreleased]

`package.json` is still at 2.0.7. Entries cite the pull request (`#N`) or, for
work that reached `main` through direct merges with no pull request, the commit.

### Added

- The Oracle MCP server plans asset imports. `get_pack` describes an owned
  pack from the files on disk: the `/Game` folders it expects, the engine
  versions it was saved with, its listing and Fab ownership record.
  `plan_import` says what to copy where in a given project, what would be
  overwritten, which references or plugins are missing and whether the engine
  version allows it. It plans the folder the asset is indexed at, or the
  whole pack with `scope: "pack"`. Neither tool writes anything. `search_assets` now returns
  asset ids and structured results, and filters by type and ecosystem. Assets
  from paths matching `ORACLE_EXCLUDE` (default `telegram`) are not offered.
- The Oracle speaks the stateless 2026-07-28 MCP protocol (`server/discover`,
  per-request metadata) beside the older `initialize` handshake.
- `scripts/thumb-derivatives/derive.py` writes 512 px copies of pack
  thumbnails with a manifest, as input for image embeddings. It reads the
  database read-only and runs under a memory ceiling.

- Rename a collection from its page header. Enter or clicking away saves,
  Esc cancels, and the assets inside stay put. Before, fixing a typo meant
  deleting the collection and rebuilding it. (#52)
- `pnpm enrich-tags` writes search keywords for each pack (what it contains,
  setting, style, synonyms) with Claude through your own Claude Code login,
  never an API key. They are stored apart from your tags, ranked below them,
  and `pnpm clear-ai-tags` removes them.
- `scripts/oracle-mcp/golden.mjs` scores Oracle searches against a list of
  real queries with known answers (hit@5), old behaviour against new.
  `golden-gen.mjs` writes a starter query list from the most-rated packs you
  own and from real transcript cues (each cue's three rarest words), skipping
  words that do not pick out one pack.
- Multi-select in the asset grid, table and collection views: click,
  Ctrl/Cmd-click, Shift-click ranges, Ctrl/Cmd-A for the filtered set, Esc to
  clear. A floating bar applies Favorite, New collection, Add tags and Remove to
  the selection, and a status bar shows the shown and total counts. Add tags
  only adds; it never replaces existing tags. (#36, #40)
- Table view next to the grid. A card with no thumbnail swaps the empty image
  area for the full name, ecosystem, size and engine range. (#36)
- Collection cards show a 2x2 mosaic of the four most recently added assets and
  an "N assets · size" line. (#36)
- Inspector tabs (Details, Description, Technical), action buttons pinned in a
  footer, and provenance: scan location, full path with a copy button, and a
  duplicate count. (#36)
- Toolbar search ranks results with FTS5/BM25 over name, marketplace title,
  seller and tags, and it keeps the active sidebar facets applied. (#32, #36)
- Sidebar facets combine (for example, unmatched Blender packs). The active set
  shows as removable chips above the grid. A Marketplace group adds Orbital
  matched and Unmatched. (#33, #36)
- Match tab: a queue of unmatched packs, largest first, with disk facts beside
  marketplace facts. "Not this one" offers the next candidate and "Not on
  Orbital" removes the pack from the queue; both survive a restart. (#36, #39)
- Inspector "Find match" / "Change match": pick from ranked Orbital candidates
  or search by hand to correct an asset's marketplace match. (#28)
- Library health page (`/health`) listing what a scan skipped: archive-only
  folders, packs buried past the depth limit, thumbnail failures, and paths near
  the Windows length limit. (a4511a3)
- Per-folder content type ("Contains": Courses or assets) in the scan-location
  editor. The scanner stamps it on every asset from that folder, and changing it
  reclassifies the folder on the next scan. A course folder is walked flat: each
  top-level folder is one course. (a4511a3, #36)
- Thumbnails for packs with no `.uasset`, taken from a preview image the pack
  ships. Sizes truncated by the walker's file cap are marked partial instead of
  shown as exact. (a4511a3)
- Settings > Marketplace "Sync FAB library" button. A stale Epic login shows an
  "Open Epic login" action instead of an error. (#23)
- Settings > Folders "Scan all" button. Folder rows show asset count, size on
  disk and last scan. (#24, #36)
- Learn course index: chapters and lessons in author order, lesson durations
  read from MP4 headers, a resume position per lesson, vendor attribution from
  folder names, and titles and cover art recovered from disk. Unextracted
  multi-part archives are labelled as archives to extract instead of "0 videos".
  `pnpm backfill:course-sources` attributes vendors for courses already
  indexed. (#36)
- Learn player captions from the subtitle sidecars (SubRip is converted to
  WebVTT on the fly). When a lesson has several sidecars, English is preferred.
  (#39, #50)
- MPEG-TS (`.ts`) lessons are indexed, detected by packet sync bytes so
  TypeScript sources are not mistaken for video. The player reports a container
  the browser cannot decode and offers the default player. `pnpm remux` rewrites
  such lessons to MP4 without re-encoding and keeps the originals. (#39, #41,
  #44)
- Ask this course (Learn > course detail): streamed answers from a local
  OpenAI-compatible server or headless Claude Code, with `[[lesson@seconds]]`
  citation chips that seek the player. Provider and context budget are set in
  Settings > AI. (#46)
- Oracle MCP server (`scripts/oracle-mcp/server.mjs`) with `search_transcripts`,
  `get_context`, `list_courses`, `search_lessons` and `search_assets`.
  (#37, #49)
- Whisper backfill (`scripts/asr/backfill.py`) that writes `.srt` sidecars the
  scanner ingests, English translation for foreign-language lessons, and
  `--only transcribe|translate` to run one pass without the other. (#37, #50,
  #53)
- Founders Grotesk as the primary typeface, with Capsize-trimmed `cap-N` type
  classes generated by `pnpm capsize`. (#22)
- Developer handbook in `docs/devbook/` (mdBook, one Diátaxis mode per page) and
  `DESIGN.md` v2, which replaces two conflicting design specs with one. (#54,
  #36)

### Changed

- Oracle searches relax step by step when a query finds fewer than five
  results: asset and docs words prefix-match like the search box, a word with
  no hits is corrected to the nearest word in the index, and transcript and
  asset searches fall back to any of the words, ranked by BM25. Each
  relaxation is named in a note above the results.
- Navigation is three tabs: Library, Match and Learn. Collections and Library
  health moved into the sidebar. (#36)
- Settings is a routed page (`/settings/<tab>`) instead of a dialog, so each tab
  has an address and Back walks through them. Tabs are Folders, Marketplace,
  Storage, AI and About. Storage replaces System with database path and size,
  thumbnail-cache size and a confirmed purge, log folder, per-folder disk use,
  and a Copy diagnostics button. (#36)
- Rating, review and price sorts show how many assets they cover ("N matched")
  instead of posing as library-wide. (#36)
- Transcript cues live in an indexed `transcript_cues` table, with
  `transcript_fts` as an external-content index over it. A one-time migration at
  first launch drops cues orphaned by earlier scans (60% of the rows on the
  measured library) and takes about 11 seconds on 4.6 million cues. Search
  ranking no longer counts stale rows, and `get_context` drops from about 1.1 s
  to under 1 ms. (#51)
- Orbital matching scores long pack names with a word-set similarity beside the
  fuzzy score, so an exact long name is no longer rated low. The word-set score
  only ever raises a confident match. (12c2de5, f133764)
- CI runs on `main`. The pre-commit hook passes when no staged file is one Biome
  handles. (#35)
- With the inspector open, Escape in a confirm dialog, menu or picker closes
  that dialog, as it should. The inspector caught Escape first, closed itself
  behind the dialog and left the dialog open. The gallery's arrow keys also
  leave an open menu alone. (#64)
- Learn reads the length of fragmented MP4 lessons (DASH downloads, some screen
  recorders). Their header says 0, so they showed as 0:00 and pulled the course
  total down, and the 0 was kept on every later scan. The length now comes from
  the fragment header or the segment index, or stays unknown. (#63)
- Thumbnails no asset uses any more are deleted a minute after launch. A pack
  that was renamed, moved or removed without notes, tags or collections left
  its thumbnail behind for good, so the cache only grew. Only files over a day
  old are removed. (#62)

### Fixed

- Files in a folder you remove or switch off stop loading at once. The app's
  local-file allowlist only ever grew while it ran, so thumbnails and videos
  from that folder stayed readable until a restart.
- A re-scan no longer re-reads and re-indexes every subtitle in the library.
  A sidecar whose size and timestamps are unchanged since it was last
  indexed is skipped, so re-scanning a large course library does far less disk
  and database work. The first scan after updating indexes every sidecar once.
- "Scan all" skips a folder you remove or switch off during the sweep, including
  the one scanning at that moment. A removed folder used to be reported as
  failed, and a switched-off one was scanned anyway.
- The Learn course list narrows with the window (280 to 420px), so at 1024px
  the lesson pane is no longer squeezed beside a fixed 420px list. (#44)
- The course play card offers the next unfinished lesson ("Up next") after you
  finish one, instead of falling back to lesson 1, and "Watch again" once every
  lesson is done. Opening a finished lesson starts it from the top rather than
  at its last frame, and rewatching it no longer un-ticks it. (#39)
- Ask this course keeps working after a question fails. The failed question
  went into the next request's history, giving two user turns in a row, which
  many local chat templates reject; every later question then failed too. Only
  answered questions are sent now. (#38)
- Small-type overrides now take effect. `cn()` did not know the Capsize
  `cap-N` classes, so a component given `cap-12` over a `cap-14` base kept
  both and rendered at 14px. Small buttons, the sort control and select menus
  now render at the size their call sites ask for.
- Signing in to Epic for the FAB sync works from the app. The first sync, or
  one with a login a token refresh can't revive, opens a dialog: open Epic's
  sign-in page, paste the code it shows, and the sync runs. A first sync used
  to show terminal instructions (`pnpm enrich-fab --fab-token …`) in a toast,
  and a stale login offered a link with nowhere to put the result. The CLI
  now signs in on its first run instead of exiting.

- Match says when Orbital Market can't be reached instead of "No candidate
  found", offers Try again, and disables "Not on Orbital" (and its D key) for
  that pack, since dismissing it would drop it from the queue on the strength
  of a network error. The raw "Orbital request failed: /api/products/search"
  toast no longer follows you to other screens.
- The library toolbar and the selection bar fit a narrow grid column (a small
  window with the inspector open). The bar no longer wraps each label onto two
  or three lines, and the Grid/Table switch is no longer pushed under the
  inspector. Below about 670px the labels become icon tooltips.
- The command palette's "Type a command or search…" box searches the library: any
  text offers "Search the library for …", which opens Assets with that query.
  It used to answer an asset name with "No matches." The asset search box also
  stopped wiping a query set from elsewhere a moment after it landed. (#43)
- Opening an asset's folder from a context menu or Library Health says why
  when it can't (the pack moved, or its scan folder is paused) instead of
  doing nothing. (#54)
- The asset context menu says "Open in File Explorer" on Windows, "Open in
  Finder" on macOS and "Open Folder" on Linux, instead of "Reveal in Finder"
  everywhere. It opens the pack folder, so it no longer says "reveal". (#54)
- A failed action shows its error once, not twice: removing assets, deleting
  a collection, removing from a collection, removing a scan folder, purging
  thumbnails and saving the Ask settings. (#56)
- In Add to collection, pressing Enter twice no longer creates the new
  collection twice, and retrying after a failed add uses the collection the
  first try created instead of leaving an empty one behind. A failure says
  which step failed. (#55)
- A restored window is always reachable. It used to come back where it was if
  any pixel overlapped a display, and at its saved size even on a smaller
  screen, so a window saved on a large monitor could open with its title bar
  above the top of a laptop screen. Now the title bar must be on a display, the
  window is shrunk to that display and nudged inside it, and otherwise it is
  centred on the primary display.
- Local thumbnails, preview images and course videos load on macOS and Linux.
  Chromium took the first folder of every path (`Users`, `home`) as the URL's
  host, so the protocol handler rebuilt a relative path and answered 403. Asset
  URLs now carry a fixed `local` host, which also fixes Windows UNC paths.
- Thumbnail extraction runs fewer child processes on small machines: one per
  4 GB of RAM (at most four). Four at once could ask for ~6.5 GB at peak,
  more than an 8 GB laptop has to spare.
- Library Health's "N skipped" badge counts only folders the scan left out.
  Packs that were indexed but have no thumbnail or very long paths are warnings,
  and counting them made a library with no previews read as thousands skipped.
  (#42)
- Pre-migration database backups no longer pile up. Each update that ran a
  migration left a full copy of the catalog (gigabytes once transcripts are
  indexed) and none were ever deleted; after a clean upgrade only the newest
  two are kept. A backup that fails part-way (disk full) is removed instead
  of left truncated.
- Adding a folder that is already in the library, spelled differently
  (`E:\Packs\`, `e:/packs`), is refused with the name of the existing folder.
  Two locations on one folder took each pack from the other on every scan, and
  removing either deleted the notes, tags and collections on all of them. An
  exact repeat used to fail with a raw database error. (#53)
- Hardening: the app opens only media, documents and folders with their
  default app. Anything inside a scan folder could be opened before, and
  opening a program or shortcut (`.exe`, `.bat`, `.lnk`, `.command`) runs it.
  A macOS `.app` folder is revealed instead of launched. (#61)
- Removing a scan location while it was scanning no longer ends in a "scan
  failed" error. The scan went on writing rows for the removed location and
  failed on them; removing a location now stops its scan and its thumbnail
  extraction, and the scan reports the folder as removed. (#60)
- Learn: a library scan while a lesson was playing gave every lesson a new
  id, so each progress save after it failed (an error toast every five
  seconds) and the position was lost until the lesson was reopened. Lessons
  now keep their id across scans, with their progress and transcript. (#59)
- Tags stay together. A FAB sync replaced a pack's tags in search, the tag
  filter and the card with its FAB categories, so your own tags on that pack
  stopped matching; editing its tags afterwards dropped the FAB categories
  instead. FAB categories are now stored as tags next to yours, and a one-time
  repair restores both on libraries synced before. Removing an AI or FAB tag
  in Manage tags now removes it; before, it came straight back. (#58)
- Orbital enrichment respects what you decided in the Match view. The bulk run
  no longer auto-matches a pack you dismissed, or to a listing you rejected,
  and accepting a match that then fails (Orbital unreachable, listing gone) no
  longer throws away your earlier rejections. (#57)
- Removing assets from the library now says what actually happens. The next
  scan of their folder adds them back as new assets, and the dialog counts the
  notes, tags, favorites, collection entries, watch progress and match
  decisions that go with them for good. Old Fab vault entries, which no scan
  adds back, are called out as gone for good. The old text said they "will be
  removed from your library". Removing more than about 32,000 assets at once
  no longer fails. (#51)
- Inspector notes no longer lose or misplace edits. A note typed just before
  leaving the screen is saved instead of dropped. The previous asset's text and
  stars no longer show (and get saved) on the next asset while its note loads.
  Reopening an asset within 30 seconds shows the saved text, not the old one,
  and merely focusing the field no longer writes an empty note. Editing text or
  stars also no longer erases the tested-version and reminder lists that the
  Unity ownership merge carries over. (#49)
- A library sweep no longer reports folders as failed that scanned fine.
  Starting "Refresh library" from the command palette while "Scan all" was
  running ran a second sweep against the first. Each listed the other's
  folders as "already running" failures, and the progress panel got two
  starts and two finishes. A second request now joins the running sweep. A
  sweep that reaches a folder whose own "Scan now" is still going waits for
  that scan's result instead of failing it. (#50)

- Unreal packs with joined-up names (`ModularSciFiCorridor`) are found by the
  words inside them ("corridor", "scifi") in the search box and the Oracle. The
  pack scanner now writes a split copy of the name for search, and existing
  rows are filled once at startup instead of waiting for a rescan.
- Subtitle files whose lines end in a doubled carriage return (CR CR LF), or
  with no blank line between cues, were indexed as one cue holding the whole
  transcript, which then crowded real cues out of search (949 files in one
  library). Cues are now read line by line. Rescan to re-index them.
- Oracle asset and docs searches no longer prefix-match common words: in
  "do I have a corridor pack", `"a"*` and `"do"*` matched almost every pack, and
  requiring "pack" hid packs whose names do not say it. Whole-word matches now
  rank above partial ones, and "world scape" also tries "worldscape".
- Oracle `search_assets` folds a copy of a pack kept under a short folder name
  into the fully named copy when the marketplace title and size match.
- Removing a scan location now says exactly what goes with it: how many assets
  leave the library, and how many notes, tagged assets, favorites and
  collection entries are deleted. The old dialog said the indexed assets would
  stay, which was false. (#21)
- Course chapters follow the sections under the course folder. A course whose
  sections each keep lessons in a `Videos/` subfolder used to show one merged
  "Videos" chapter. Existing courses regroup on their next scan. (#21)
- Headless jobs (`pnpm refresh-scans`, `enrich-orbital`, `enrich-fab`,
  `extract-thumbs`, `backfill:course-sources`) now exit `1` when a scan
  location fails, the FAB library fetch fails, `enrich-orbital` gets no answer
  at all, the job throws, the database cannot open, or Omnidex is already open
  (they used to exit `0` without running). They no
  longer hang on a closed stdin or an unhandled error, never show a modal
  dialog, and `refresh-scans` waits for thumbnail extraction before it exits.
  The window's error dialog now shows once per burst of errors. (#18)
- Marketplace enrichment no longer gives up on packs after a bad network
  moment: rate-limit, server and connection errors leave a pack to be retried
  on the next run instead of marking it tried, and an unresponsive Orbital
  Market now stops the run. Other 4xx errors are no longer retried. (#13)
- FAB sync reports a failed or interrupted library fetch instead of finishing
  as if the library were empty, and no longer enriches from a partial library.
  Packs with both an asset id and a listing id now rematch, and listings
  without a type are stored as "Asset". (#13)
- Ask now says "Cancelled." when you stop an answer instead of blaming the model server, reports a Claude Code login failure as an error instead of showing it as the answer, keeps the last line of a streamed local answer, and rechecks for the Claude Code CLI after a slow first check (#16).
- Removed the unused renderer-callable uasset IPC handlers, so a bad `.uasset` path can no longer abort the main process (#16).
- A folder that briefly fails to open during a scan (permissions, a busy file,
  a network share dropping out) no longer deletes the packs under it, with
  their favourites and enrichment. The scan keeps them and lists the folder
  under "Could not be read" in Library Health. (#15)
- A pack whose only `.umap`/`.uasset` sits past the 5,000-file walk cap is
  stored as an Unreal pack, not a plain folder, and a pack of exactly 5,000
  files no longer shows its size as partial. (#15)
- Cancelling a refresh of all locations now stops the location being scanned,
  not only the ones after it. (#15)
- Oracle MCP: `search_lessons` now applies every term in SQL (matches past the first 2,000 rows were lost), matches non-ASCII titles case-insensitively, `limit` is validated on every tool, and a malformed JSON line gets a `-32700` reply instead of hanging the client (#14).
- Library fixes: thumbnails and files under folders containing `#` or `?` now
  load; name sorting ignores case and pages no longer repeat or skip tied rows;
  sidebar counts no longer include packs missing from disk; `_` and `%` in
  search and tag filters match literally; clearing the thumbnail cache no
  longer wipes course cover paths (#12).
- Courses keep their state across rescans: Resume returns to the lesson you
  last played instead of an arbitrary one, a course cover found by the scan is
  no longer replaced by a stray image from the background thumbnail job, and a
  lesson whose duration could not be read is retried rather than kept unknown
  forever. (#11)
- Subtitles: UTF-16 and Windows-1252 sidecars are decoded correctly instead of
  giving no cues or replacement characters; a separator line holding only
  spaces no longer merges two cues; CR-only files parse; and `Lesson.EN.srt`
  pairs with `Lesson.mp4`. (#11)
- Windows: every local thumbnail was rejected by the `omnidex-asset://` handler
  because Chromium dropped the drive colon from the URL. (b6ea674)
- Video seeking and Learn's resume-at-position: the asset protocol now answers
  range requests with `206` and `Content-Range`. (#42)
- Renaming or moving a pack folder no longer deletes its collection membership,
  tags and notes. The scan marks such rows missing instead of deleting them.
  (#36)
- One malformed `.uasset` no longer aborts a whole scan. Thumbnail extraction
  runs in disposable child processes, and a crashed file is retried alone before
  it is reported as malformed. (#51, #52)
- Search returned courses and soft-deleted packs that the grid excluded. Both
  now share one filter. (#36)
- Course chapters sorted as 1, 10, 11, 2; they now sort numerically. (#36)
- Text with descenders was clipped under Capsize's trimmed line box. (#36)
- Subtitle sidecars named `<video>.mp4.srt`, which the Whisper backfill writes,
  never paired with their video. (#39)
- A fresh install gave Ask an 8k context budget instead of the default. (#48)
- The Orbital API returns price and rating as strings for some items, which
  crashed the match picker. They are converted to numbers when read. (#29)
- `pnpm gen:test-library` failed on Windows because one generated pack name
  contained a character Windows paths forbid. (#38)
- The scan progress panel stopped updating after the first route change.
  electron-trpc closed every subscription on each hash navigation while the
  renderer still believed it was subscribed; a patch now leaves same-document
  navigations alone. (#64)
- Single-letter shortcuts fired while typing: searching for "arcade" in Match's
  manual search accepted, dismissed and rejected the pack. Shortcuts now ignore
  keys typed into text fields and chords with modifiers they did not ask for,
  and Ctrl/Cmd-A in the search box selects its text instead of every asset. The
  command palette (Ctrl/Cmd-K) still opens from anywhere. (#19)
- The asset selection survived a facet, search or sort change, so after
  selecting all and switching to Favorites the bulk bar still counted the
  hidden rows and Remove, Add tags and New collection acted on them. Changing
  what the list shows now clears the selection. Favoriting also refreshes the
  inspector and the asset count. (#19)
- Manage tags could open before the asset's tags had loaded, show "No tags
  yet", and then save only the new tag, replacing the existing ones. The modal
  now waits for the tags and blocks saving if they fail to load. (#19)
- Learn: pausing or closing a lesson left the course percentage, chapter
  checkmarks and Resume position stale for up to 30 seconds, so Resume reopened
  at the old spot. Clicking a transcript hit or Ask citation in the lesson
  already playing did not seek, and a hit's time could carry into the next
  lesson opened with Resume. (#19)

### Removed

- The `/fab` and Projects tabs, and the Settings "Version control" tab. (#36)
- The `assets.listByCategory` tRPC procedure and its repository function,
  replaced by the sidebar `match_status` facet. (#33)
- BMAD tooling. The Orbital classify scripts moved to `scripts/`. (df7d20d)

## [2.0.7] - 2026-06-13

This is the current release. The macOS installer
(`dist-installer/Omnidex-2.0.7-arm64.dmg`) ships from this version.

### Added

- Reproducible install: a fresh `git clone && pnpm install` runs without manual
  steps. `postinstall` downloads the Electron binary
  (`scripts/ensure-electron.mjs`), rebuilds `better-sqlite3` and `keytar` to
  Electron's ABI via `electron-rebuild`, then idempotently applies the
  electron-trpc patch (`scripts/apply-patches.mjs`). The patch wires superjson
  into electron-trpc's transformer; without it every tRPC call fails.
- macOS packaging via `pnpm package:mac` (`scripts/package-mac.mjs`): builds the
  app icon, compiles the napi addon for `aarch64-apple-darwin`, runs the app
  build, then `electron-builder --mac --arm64`. Output is
  `dist-installer/Omnidex-<version>-arm64.dmg` plus a matching `.zip`.
- Windows packaging via `pnpm package` (`scripts/package-win.mjs`): NSIS x64
  installer (`Omnidex-Setup-<version>.exe`). Must run on Windows; the script
  guards against non-`win32` platforms because the native modules cannot be
  cross-compiled.
- Real-asset test fixtures: `pnpm gen:test-library` generates an on-disk UE test
  library of real marketplace pack names; `pnpm smoke:scan <path>` runs the
  filesystem walker against a directory without Electron and prints detected
  folders.
- Vitest unit suite and a single Ubuntu CI job (`.github/workflows/ci.yml`)
  running `pnpm lint`, `pnpm check`, and `pnpm test:coverage` on push/PR to
  `master`. CI installs with `--ignore-scripts`; unit tests use Node's built-in
  `node:sqlite` instead of better-sqlite3. There is no build/package matrix in
  CI; installers are built locally.

### Changed

- Pinned toolchain: pnpm `11.1.3` (via `packageManager`) and Node 24
  (`.nvmrc`, `engines.node`). `pnpm-workspace.yaml` sets
  `strictDepBuilds: false` so a clean install prints the ignored-builds notice
  instead of failing.
- Pre-commit hook (Husky, `.husky/pre-commit`) runs
  `biome check --write --staged` and blocks the commit on any unfixable
  lint/format violation.

### Fixed

- Stopped shipping broken builds: builds now produce a working installer from a
  clean checkout.

### Known limitations

- Data operations run only from the CLI today; they are not wired into the
  running UI:
  - `pnpm refresh-scans` scans all active scan locations into the database.
  - `pnpm extract-thumbs` extracts missing thumbnails from `.uasset` files via
    the napi addon.
  - `pnpm enrich-orbital` matches assets against orbital-market.com and writes
    metadata.
  - `pnpm enrich-fab` pulls the user's FAB library (Epic OAuth) and enriches
    matches.
- The Settings "Scan now" button and the in-app scan/enrich controls are not
  connected to any action. The tRPC router exposes only `assets`,
  `scanLocations`, `collections`, `notes`, and `settings`; there is no
  `scanner` or `enrich` procedure. Adding a scan location does not trigger a
  scan of it.

## [2.0.0] - 2026-04-23

### Added

- FTS5 full-text search inside the local SQLite database
  (`20260423000000_add_fts5_search.up.sql`), backed by `fuse.js` for fuzzy
  matching and `fast-glob`/`fast-glob`-driven filesystem walking.
- Asset browsing UI: virtualized asset grid (`AssetGrid`), inspector panel with
  metadata, gallery, and shell actions (open file location / external URL).
- Filtering and sorting: source filters (all / favorites / fab / category /
  ecosystem), 14 sort options, debounced URL-bound text search, favorite toggle.
- Collections: create, delete, and add/remove assets via the `collections`
  tRPC router.
- Scan-location management: list, add (folder picker), pause/activate, and
  delete via the `scanLocations` tRPC router.
- Notes and settings persistence.

### Changed

- Migrated off the previous Tauri-era stack to Electron + React. The earlier
  Tauri/Rust-backend and Svelte/Vue frontends were removed along with their
  CI workflows and source directories. The only remaining Rust is the
  `@omnidex/uasset` napi addon under `native/uasset/`.
- Search moved into in-process SQLite FTS5; database access uses better-sqlite3
  with hand-written `.up.sql` migrations run by `electron/main/db/migrator.ts`.

### Removed

- Dead Tauri-era directories and the old platform build workflows.

[Unreleased]: https://github.com/Umbra-Lab/Omnidex/compare/v2.0.7...HEAD
[2.0.7]: https://github.com/Umbra-Lab/Omnidex/releases/tag/v2.0.7
[2.0.0]: https://github.com/Umbra-Lab/Omnidex/releases/tag/v2.0.0
