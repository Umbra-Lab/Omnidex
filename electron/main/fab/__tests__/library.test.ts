import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Database } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fabLibrarySummary, listFabLibrary } from '../../db/repos/fab-library';
import { importFabLibraryFile, normalizeFabLibraryItem, syncFabLibrary } from '../library';

/**
 * The Fab account library kept beside the scanned packs: both input shapes
 * normalise to one row, a sync replaces the stored list, and each row says
 * whether the listing is on this PC. In-memory node:sqlite, no Electron.
 */

const SCHEMA = /* sql */ `
CREATE TABLE assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  file_path TEXT,
  display_title TEXT,
  content_format TEXT,
  missing_since TEXT,
  orbital_fab_id TEXT,
  fab_item_id TEXT,
  fab_listing_uid TEXT
);
CREATE TABLE fab_library_items (
  listing_uid TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  thumbnail TEXT,
  user_seller_name TEXT,
  category_name TEXT,
  namespace TEXT,
  is_downloaded INTEGER NOT NULL DEFAULT 0,
  local_path TEXT,
  cache_size INTEGER,
  synced_at TEXT NOT NULL
);`;

let db: Database;
let dir: string;

beforeEach(() => {
  const d = new DatabaseSync(':memory:');
  d.exec('PRAGMA foreign_keys = ON');
  d.exec(SCHEMA);
  // Apply the real migration on top of the April table, so the test fails if
  // the migration and the repo ever disagree.
  d.exec(
    readFileSync(
      join(import.meta.dirname, '../../db/migrations/20261129000000_fab_library_matches.up.sql'),
      'utf8',
    ),
  );
  db = d as unknown as Database;
  dir = mkdtempSync(join(tmpdir(), 'fab-lib-'));
});

afterEach(() => {
  (db as unknown as { close: () => void }).close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(name: string, extra: Record<string, string | null> = {}): number {
  const cols = ['name', 'file_path', ...Object.keys(extra)];
  const vals = [name, `E:/Organized/${name}`, ...Object.values(extra)];
  const info = db
    .prepare(`INSERT INTO assets (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...vals);
  return Number(info.lastInsertRowid);
}

const plugin = (listingId: string, title: string, extra: Record<string, unknown> = {}) => ({
  listingId,
  title,
  seller: 'Seller',
  listingType: '3d-model',
  fabUrl: `https://www.fab.com/listings/${listingId}`,
  assetFormats: ['unreal-engine'],
  engineVersions: ['UE_5.1', 'UE_5.4'],
  thumbnailUrl: 'https://media.fab.com/x.jpg',
  ...extra,
});

describe('normalizeFabLibraryItem', () => {
  it('reads the Unreal plugin shape', () => {
    expect(normalizeFabLibraryItem(plugin('u1', 'Pack'))).toMatchObject({
      listingUid: 'u1',
      title: 'Pack',
      seller: 'Seller',
      engineVersions: ['UE_5.1', 'UE_5.4'],
      fabUrl: 'https://www.fab.com/listings/u1',
    });
  });

  it('reads the Fab web library shape', () => {
    const item = normalizeFabLibraryItem({
      title: 'Web Pack',
      seller: 'S',
      assetId: 'asset-1',
      customAttributes: [{ ListingIdentifier: '0f8fad5b-d9cb-469f-a165-70867728950e' }],
      images: [{ url: 'https://a/1.jpg' }, { url: 'https://a/f.jpg', type: 'Featured' }],
      projectVersions: [{ engineVersions: ['UE_5.2'] }, { engineVersions: ['UE_5.3', 'UE_5.2'] }],
      categories: [{ name: 'Props' }],
    });
    expect(item).toMatchObject({
      listingUid: '0f8fad5b-d9cb-469f-a165-70867728950e',
      thumbnail: 'https://a/f.jpg',
      engineVersions: ['UE_5.2', 'UE_5.3'],
      categoryName: 'Props',
      fabUrl: 'https://www.fab.com/listings/0f8fad5b-d9cb-469f-a165-70867728950e',
    });
  });

  it('drops items with no id or title, and non-https links', () => {
    expect(normalizeFabLibraryItem({ title: 'No id' })).toBeNull();
    expect(normalizeFabLibraryItem({ listingId: 'x' })).toBeNull();
    expect(
      normalizeFabLibraryItem(plugin('x', 'T', { fabUrl: 'javascript:alert(1)' }))?.fabUrl,
    ).toBeNull();
  });
});

describe('syncFabLibrary', () => {
  it('stores every listing and says which are on this PC', () => {
    const arcade = seed('Arcade Space Shooter Template 5.3');
    seed('Medieval Village Kit Megapack');
    const vault = seed('Advanced7bcd6a7df627V2', { orbital_fab_id: 'uid-vault' });
    seed('A Course', { content_format: 'video' });

    const r = syncFabLibrary(
      db,
      [
        plugin('a', 'Arcade Space Shooter Template'),
        plugin('uid-vault', 'Advanced Puzzle Constructor'),
        plugin('m', 'Medieval Village Kit'),
        plugin('n', 'Not Downloaded Pack'),
        plugin('c', 'A Course'),
        { title: 'broken' },
      ],
      'unreal-plugin',
    );
    expect(r).toMatchObject({ total: 5, local: 2, maybe: 1, fabOnly: 2, skipped: 1 });

    const local = listFabLibrary(db, { status: 'local' }).rows;
    expect(local.map((x) => x.asset_id).sort()).toEqual([arcade, vault].sort());
    expect(local.find((x) => x.asset_id === arcade)?.local_path).toBe(
      'E:/Organized/Arcade Space Shooter Template 5.3',
    );
    const maybe = listFabLibrary(db, { status: 'maybe' }).rows[0];
    expect(maybe).toMatchObject({ title: 'Medieval Village Kit', match_kind: 'close-name' });
    // A course is never a pack, so the same-named listing stays Fab-only.
    const fabOnly = listFabLibrary(db, { status: 'fab-only' }).rows.map((x) => x.title);
    expect(fabOnly).toEqual(['A Course', 'Not Downloaded Pack']);
  });

  it('replaces the stored list, so a listing that left the account leaves', () => {
    syncFabLibrary(db, [plugin('a', 'One Pack'), plugin('b', 'Two Pack')], 'unreal-plugin');
    syncFabLibrary(db, [plugin('b', 'Two Pack')], 'fab-web');
    const s = fabLibrarySummary(db);
    expect(s.total).toBe(1);
    expect(s.source).toBe('fab-web');
  });

  it('refuses a list with nothing usable instead of wiping the library', () => {
    syncFabLibrary(db, [plugin('a', 'One Pack')], 'unreal-plugin');
    expect(() => syncFabLibrary(db, [{ title: 'no id' }], 'unreal-plugin')).toThrow();
    expect(fabLibrarySummary(db).total).toBe(1);
  });

  it('falls back to Fab-only when the matched pack is removed', () => {
    const id = seed('Arcade Space Shooter Template');
    syncFabLibrary(db, [plugin('a', 'Arcade Space Shooter Template')], 'unreal-plugin');
    db.prepare('DELETE FROM assets WHERE id = ?').run(id);
    expect(fabLibrarySummary(db)).toMatchObject({ local: 0, fabOnly: 1 });
  });

  it('searches titles, sellers and folder names literally', () => {
    seed('My Folder 100%');
    syncFabLibrary(
      db,
      [plugin('a', 'My Folder'), plugin('b', 'Other', { seller: 'Acme_Studio' })],
      'unreal-plugin',
    );
    expect(listFabLibrary(db, { search: '100%' }).rows.map((r) => r.title)).toEqual(['My Folder']);
    expect(listFabLibrary(db, { search: 'acme_' }).total).toBe(1);
    expect(listFabLibrary(db, { search: '%' }).total).toBe(1);
  });
});

describe('importFabLibraryFile', () => {
  it('imports an array or a { results } object', async () => {
    const a = join(dir, 'a.json');
    writeFileSync(a, `\uFEFF${JSON.stringify([plugin('a', 'One Pack')])}`);
    expect((await importFabLibraryFile(db, a)).total).toBe(1);
    const b = join(dir, 'b.json');
    writeFileSync(b, JSON.stringify({ results: [plugin('a', 'One'), plugin('b', 'Two')] }));
    expect((await importFabLibraryFile(db, b)).total).toBe(2);
  });

  it('never lets an empty or malformed file wipe the library', async () => {
    syncFabLibrary(db, [plugin('a', 'One Pack')], 'unreal-plugin');
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '[]');
    await expect(importFabLibraryFile(db, empty)).rejects.toThrow(/no items/);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"nope":1}');
    await expect(importFabLibraryFile(db, bad)).rejects.toThrow(/no list/);
    expect(fabLibrarySummary(db).total).toBe(1);
  });
});
