import { readFile } from 'node:fs/promises';
import type { Database } from 'better-sqlite3';
import {
  type FabLibraryItemInput,
  type FabLibrarySummary,
  fabLibrarySummary,
  loadMatchCandidates,
  replaceFabLibrary,
} from '../db/repos/fab-library';
import { matchFabListings } from './library-match';

/**
 * Store a Fab account library and match it to the scanned packs.
 *
 * Two sources produce the list. Omnidex's own Epic sign-in (`enrichFab`) gets
 * Fab's web library pages; the Unreal editor's Fab plugin (`SearchFabMyLibrary`)
 * gets a flatter shape, which a person can export to JSON and import here when
 * the web sign-in is not set up. Both are normalised to one row shape.
 */

const FAB_LISTING_URL = 'https://www.fab.com/listings/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];

function nameOf(v: unknown): string | null {
  if (typeof v === 'string') return str(v);
  if (v && typeof v === 'object') return str((v as { name?: unknown }).name);
  return null;
}

/**
 * One raw library item, from either source, to the stored shape. Returns null
 * for anything without a listing id and a title: those cannot be shown or
 * matched, and inventing an id would make every sync duplicate them.
 */
export function normalizeFabLibraryItem(raw: unknown): FabLibraryItemInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const title = str(r.title);

  // Web library pages carry the listing id in customAttributes.ListingIdentifier
  // (same rule as enrichFab's extractFabListingId); the plugin calls it listingId.
  let listingUid = str(r.listingId);
  if (!listingUid && Array.isArray(r.customAttributes)) {
    for (const attr of r.customAttributes) {
      const id =
        attr && typeof attr === 'object'
          ? str((attr as Record<string, unknown>).ListingIdentifier)
          : null;
      if (id) {
        listingUid = id;
        break;
      }
    }
  }
  listingUid ??= str(r.assetId);
  if (!listingUid || !title) return null;

  const engineVersions = strList(r.engineVersions);
  if (engineVersions.length === 0 && Array.isArray(r.projectVersions)) {
    for (const pv of r.projectVersions) {
      for (const ev of strList((pv as { engineVersions?: unknown } | null)?.engineVersions)) {
        if (!engineVersions.includes(ev)) engineVersions.push(ev);
      }
    }
  }

  let thumbnail = str(r.thumbnailUrl);
  if (!thumbnail && Array.isArray(r.images)) {
    const imgs = r.images as { url?: unknown; type?: unknown }[];
    const featured = imgs.find((i) => i && i.type === 'Featured' && str(i.url));
    thumbnail = str(featured?.url) ?? str(imgs[0]?.url);
  }

  const categories = Array.isArray(r.categories) ? r.categories.map(nameOf).filter(Boolean) : [];
  const fabUrl =
    str(r.fabUrl) ??
    str(r.url) ??
    (UUID.test(listingUid) ? `${FAB_LISTING_URL}${listingUid}` : null);

  return {
    listingUid,
    title,
    seller: str(r.seller) ?? nameOf(r.user),
    listingType: str(r.listingType),
    categoryName: (categories[0] as string | undefined) ?? null,
    thumbnail,
    fabUrl: fabUrl && /^https:\/\//.test(fabUrl) ? fabUrl : null,
    assetFormats: strList(r.assetFormats),
    engineVersions,
    addedAt: str(r.addedAt),
  };
}

export interface FabLibrarySyncResult extends FabLibrarySummary {
  /** Raw items that had no listing id or title and were left out. */
  readonly skipped: number;
}

/** Normalise, match against the scanned packs, and replace the stored library. */
export function syncFabLibrary(
  db: Database,
  rawItems: readonly unknown[],
  source: 'fab-web' | 'unreal-plugin',
): FabLibrarySyncResult {
  const items: FabLibraryItemInput[] = [];
  let skipped = 0;
  for (const raw of rawItems) {
    const item = normalizeFabLibraryItem(raw);
    if (item) items.push(item);
    else skipped += 1;
  }
  if (items.length === 0) {
    throw new Error('No usable Fab library items (each needs a listing id and a title)');
  }
  const matches = matchFabListings(
    items.map((i) => ({ listingUid: i.listingUid, title: i.title })),
    loadMatchCandidates(db),
  );
  replaceFabLibrary(db, items, matches, source);
  return { ...fabLibrarySummary(db), skipped };
}

/** Read a JSON export (an array, or `{ results: [...] }`) and import it. */
export async function importFabLibraryFile(
  db: Database,
  path: string,
): Promise<FabLibrarySyncResult> {
  const text = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { results?: unknown }).results)
      ? (parsed as { results: unknown[] }).results
      : null;
  if (!list) throw new Error(`${path} holds no list of Fab library items`);
  if (list.length === 0) {
    // An empty export is far more likely a failed one than an empty account;
    // never let it wipe a stored library.
    throw new Error(`${path} lists no items; the stored library was left as it was`);
  }
  return syncFabLibrary(db, list, 'unreal-plugin');
}
