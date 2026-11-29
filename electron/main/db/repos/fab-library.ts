import type { Database } from 'better-sqlite3';
import {
  type FabMatch,
  type FabMatchKind,
  type LocalAssetForMatch,
  ON_DISK_KINDS,
} from '../../fab/library-match';

/**
 * The Fab account library, kept beside the scanned packs.
 *
 * Two collections that mostly do not overlap: what the Fab account owns, and
 * what is on disk. `fab_library_items` holds the first, one row per listing,
 * with the scanned asset it matched (if any). Nothing here writes to `assets`.
 */

export interface FabLibraryItemInput {
  readonly listingUid: string;
  readonly title: string;
  readonly seller: string | null;
  readonly listingType: string | null;
  readonly categoryName: string | null;
  readonly thumbnail: string | null;
  readonly fabUrl: string | null;
  readonly assetFormats: readonly string[];
  readonly engineVersions: readonly string[];
  readonly addedAt: string | null;
}

/** Where a listing stands relative to this PC. */
export type FabLibraryStatus = 'local' | 'maybe' | 'fab-only';

export interface FabLibraryRow {
  readonly listing_uid: string;
  readonly title: string;
  readonly seller: string | null;
  readonly listing_type: string | null;
  readonly thumbnail: string | null;
  readonly fab_url: string | null;
  readonly asset_formats: string[];
  readonly engine_versions: string[];
  readonly added_at: string | null;
  readonly status: FabLibraryStatus;
  readonly match_kind: FabMatchKind | null;
  readonly match_score: number | null;
  readonly asset_id: number | null;
  /** Folder name of the matched pack, as it is on disk. */
  readonly asset_name: string | null;
  readonly local_path: string | null;
}

export interface FabLibrarySummary {
  readonly total: number;
  readonly local: number;
  readonly maybe: number;
  readonly fabOnly: number;
  /** ISO time of the last import, or null when the library was never synced. */
  readonly syncedAt: string | null;
  /** 'fab-web' (Omnidex's own Epic sign-in) or 'unreal-plugin' (a file export). */
  readonly source: string | null;
}

/** Scanned packs that can be the same thing as a Fab listing: no courses, nothing missing. */
export function loadMatchCandidates(db: Database): LocalAssetForMatch[] {
  const rows = db
    .prepare(
      `SELECT id, name, display_title, file_path, orbital_fab_id, fab_item_id, fab_listing_uid
         FROM assets
        WHERE content_format IS NULL AND missing_since IS NULL
        ORDER BY id`,
    )
    .all() as {
    id: number;
    name: string;
    display_title: string | null;
    file_path: string | null;
    orbital_fab_id: string | null;
    fab_item_id: string | null;
    fab_listing_uid: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    displayTitle: r.display_title,
    filePath: r.file_path,
    listingIds: [r.fab_listing_uid, r.fab_item_id, r.orbital_fab_id],
  }));
}

/**
 * Replace the stored library with a complete fresh copy. A listing that left
 * the account leaves the table. Runs as one transaction, so a failure keeps the
 * previous library intact.
 */
export function replaceFabLibrary(
  db: Database,
  items: readonly FabLibraryItemInput[],
  matches: ReadonlyMap<string, FabMatch>,
  source: string,
  syncedAt: string = new Date().toISOString(),
): void {
  const paths = new Map<number, string>();
  const ids = [...new Set([...matches.values()].map((m) => m.assetId))];
  if (ids.length > 0) {
    const rows = db
      .prepare('SELECT id, file_path FROM assets WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as { id: number; file_path: string | null }[];
    for (const r of rows) if (r.file_path) paths.set(r.id, r.file_path);
  }

  const insert = db.prepare(
    `INSERT INTO fab_library_items (
       listing_uid, title, thumbnail, user_seller_name, category_name, namespace,
       is_downloaded, local_path, cache_size, synced_at,
       listing_type, asset_formats, engine_versions, fab_url, added_at, source,
       matched_asset_id, match_kind, match_score
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM fab_library_items').run();
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.listingUid)) continue;
      seen.add(item.listingUid);
      const match = matches.get(item.listingUid);
      const onDisk = match ? ON_DISK_KINDS.has(match.kind) : false;
      insert.run(
        item.listingUid,
        item.title,
        item.thumbnail,
        item.seller,
        item.categoryName,
        onDisk ? 1 : 0,
        match ? (paths.get(match.assetId) ?? null) : null,
        syncedAt,
        item.listingType,
        JSON.stringify(item.assetFormats),
        JSON.stringify(item.engineVersions),
        item.fabUrl,
        item.addedAt,
        source,
        match?.assetId ?? null,
        match?.kind ?? null,
        match?.score ?? null,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// One CASE so the summary, the filter and each row agree on what a status is.
// A matched asset that has since been removed (ON DELETE SET NULL) falls back
// to fab-only rather than pointing at nothing.
const STATUS_SQL = `CASE
  WHEN f.matched_asset_id IS NOT NULL AND f.is_downloaded = 1 THEN 'local'
  WHEN f.matched_asset_id IS NOT NULL THEN 'maybe'
  ELSE 'fab-only' END`;

export function fabLibrarySummary(db: Database): FabLibrarySummary {
  const counts = db
    .prepare(`SELECT ${STATUS_SQL} AS status, COUNT(*) AS n FROM fab_library_items f GROUP BY 1`)
    .all() as { status: FabLibraryStatus; n: number }[];
  const n = (s: FabLibraryStatus): number => counts.find((c) => c.status === s)?.n ?? 0;
  const last = db
    .prepare('SELECT synced_at, source FROM fab_library_items ORDER BY synced_at DESC LIMIT 1')
    .get() as { synced_at: string; source: string | null } | undefined;
  return {
    total: n('local') + n('maybe') + n('fab-only'),
    local: n('local'),
    maybe: n('maybe'),
    fabOnly: n('fab-only'),
    syncedAt: last?.synced_at ?? null,
    source: last?.source ?? null,
  };
}

export interface FabLibraryQuery {
  readonly status?: FabLibraryStatus | null;
  readonly search?: string | null;
  readonly limit?: number;
  readonly offset?: number;
}

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Listings in title order, filtered by status and a plain substring search. */
export function listFabLibrary(
  db: Database,
  q: FabLibraryQuery = {},
): { rows: FabLibraryRow[]; total: number } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.status) {
    where.push(`${STATUS_SQL} = ?`);
    params.push(q.status);
  }
  const search = q.search?.trim();
  if (search) {
    // instr on lower() rather than LIKE, so % and _ in a search are literal.
    where.push(
      `(instr(lower(f.title), lower(?)) > 0 OR instr(lower(COALESCE(f.user_seller_name, '')), lower(?)) > 0 OR instr(lower(COALESCE(a.name, '')), lower(?)) > 0)`,
    );
    params.push(search, search, search);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const from = `FROM fab_library_items f LEFT JOIN assets a ON a.id = f.matched_asset_id ${clause}`;
  const total = (db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params) as { n: number }).n;
  const limit = Math.min(Math.max(q.limit ?? 200, 1), 1000);
  const offset = Math.max(q.offset ?? 0, 0);
  const rows = db
    .prepare(
      `SELECT f.listing_uid, f.title, f.user_seller_name, f.listing_type, f.thumbnail, f.fab_url,
              f.asset_formats, f.engine_versions, f.added_at, f.match_kind, f.match_score,
              f.matched_asset_id, f.local_path, a.name AS asset_name, ${STATUS_SQL} AS status
         ${from}
        ORDER BY CASE ${STATUS_SQL} WHEN 'local' THEN 0 WHEN 'maybe' THEN 1 ELSE 2 END,
                 f.title COLLATE NOCASE
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as {
    listing_uid: string;
    title: string;
    user_seller_name: string | null;
    listing_type: string | null;
    thumbnail: string | null;
    fab_url: string | null;
    asset_formats: string | null;
    engine_versions: string | null;
    added_at: string | null;
    match_kind: FabMatchKind | null;
    match_score: number | null;
    matched_asset_id: number | null;
    local_path: string | null;
    asset_name: string | null;
    status: FabLibraryStatus;
  }[];
  return {
    total,
    rows: rows.map((r) => ({
      listing_uid: r.listing_uid,
      title: r.title,
      seller: r.user_seller_name,
      listing_type: r.listing_type,
      thumbnail: r.thumbnail,
      fab_url: r.fab_url,
      asset_formats: parseList(r.asset_formats),
      engine_versions: parseList(r.engine_versions),
      added_at: r.added_at,
      status: r.status,
      match_kind: r.status === 'fab-only' ? null : r.match_kind,
      match_score: r.status === 'fab-only' ? null : r.match_score,
      asset_id: r.matched_asset_id,
      asset_name: r.asset_name,
      local_path: r.status === 'fab-only' ? null : r.local_path,
    })),
  };
}
