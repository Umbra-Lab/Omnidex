/**
 * Match Fab account listings to the packs a scan found on disk.
 *
 * Pure functions, no database: the repo loads candidates, this decides, the
 * repo writes. Matching is deliberately cheap and conservative. A listing id
 * on the asset wins outright; after that, names are compared once both sides
 * are normalised (version tags, brackets, camelCase and filler words removed),
 * so "Arcade Space Shooter Template 5.3" on disk meets "Arcade Space Shooter
 * Template" on Fab. Anything weaker is a "maybe" and never counts as on disk.
 */

export type FabMatchKind = 'listing-id' | 'same-name' | 'short-name' | 'close-name';

/** Kinds that mean "this listing is on this PC". The rest are only hints. */
export const ON_DISK_KINDS: ReadonlySet<FabMatchKind> = new Set(['listing-id', 'same-name']);

export interface FabListingForMatch {
  readonly listingUid: string;
  readonly title: string;
}

export interface LocalAssetForMatch {
  readonly id: number;
  /** The pack name the scanner resolved (can differ from the folder). */
  readonly name: string;
  readonly displayTitle?: string | null;
  /** Where the pack is; its last segment is the folder name a person chose. */
  readonly filePath?: string | null;
  /** Any Fab/Epic listing ids already stored on the asset. */
  readonly listingIds?: readonly (string | null | undefined)[];
}

export interface FabMatch {
  readonly assetId: number;
  readonly kind: FabMatchKind;
  readonly score: number;
}

// Words that carry no identity in a pack name. "pack" and "ue" are the big
// ones: "Sci-Fi Door Pack UE5" and "Sci-Fi Door" are the same product.
const FILLER = new Set(['pack', 'the', 'a', 'an', 'and', 'of', 'for', 'ue', 'vol']);

// Engine and pack version tags: UE5, UE 5.3, 4.27+, v2, V12, "latest".
const VERSION_TAG = /\b(?:ue ?[45](?:\.\d+)?|v?\d\.\d+\+?|[45] \d{1,2}\+?|v\d{1,3}|latest)\b/gi;

/** The identifying words of a pack or listing name, lowercased, in order. */
export function titleWords(text: string | null | undefined): string[] {
  if (!text) return [];
  const spaced = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(VERSION_TAG, ' ')
    // Split camelCase and letter/digit runs before lowercasing.
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  return (spaced.match(/[a-z0-9]+/g) ?? []).filter((w) => !FILLER.has(w));
}

/** One string per name, so "Sci-Fi Door" and "SciFi Door" compare equal. */
export function titleKey(text: string | null | undefined): string {
  return titleWords(text).join('');
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i += 1) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Sørensen–Dice over character bigrams: cheap, order-aware enough for names. */
function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return (2 * shared) / (a.length - 1 + (b.length - 1));
}

/** Below this, a shared-words guess is noise rather than a "maybe". */
export const CLOSE_NAME_THRESHOLD = 0.65;

interface Indexed {
  readonly asset: LocalAssetForMatch;
  readonly words: ReadonlySet<string>;
  readonly key: string;
}

/**
 * Decide, for each listing, which local asset (if any) is the same pack.
 * Returns a map keyed by listing uid; listings with no match are absent.
 */
export function matchFabListings(
  listings: readonly FabListingForMatch[],
  assets: readonly LocalAssetForMatch[],
): Map<string, FabMatch> {
  const byListingId = new Map<string, number>();
  const byKey = new Map<string, number>();
  const byWord = new Map<string, Indexed[]>();

  for (const asset of assets) {
    for (const id of asset.listingIds ?? []) {
      if (id && !byListingId.has(id)) byListingId.set(id, asset.id);
    }
    // The resolved name is often a project or plugin name read from inside the
    // pack, and `file_path` usually points at the content folder inside the
    // folder a person named: `...\Arcade Space Shooter Template 5.3\
    // ArcadeSpaceShooterTemplat`. So the path's last two segments are spellings
    // too. The parent can also be a category folder ("Blueprints"), so it only
    // counts for an exact multi-word name, never a short or close one.
    const segments = asset.filePath?.split(/[\\/]/).filter(Boolean) ?? [];
    const leaf = segments.at(-1) ?? null;
    const parent = segments.length >= 2 ? (segments.at(-2) ?? null) : null;
    const parentWords = titleWords(parent);
    if (parentWords.length >= 2) {
      const key = parentWords.join('');
      if (!byKey.has(key)) byKey.set(key, asset.id);
    }
    // Never a marketplace guess (`orbital_title`): those are not all right.
    const spellings = new Set([asset.name, asset.displayTitle, leaf].filter(Boolean));
    for (const name of spellings) {
      const words = titleWords(name);
      if (words.length === 0) continue;
      const key = words.join('');
      if (!byKey.has(key)) byKey.set(key, asset.id);
      const entry: Indexed = { asset, words: new Set(words), key };
      for (const w of entry.words) {
        const list = byWord.get(w);
        if (list) list.push(entry);
        else byWord.set(w, [entry]);
      }
    }
  }

  const out = new Map<string, FabMatch>();
  const pending: FabListingForMatch[] = [];
  const claimed = new Set<number>();

  for (const listing of listings) {
    const byId = byListingId.get(listing.listingUid);
    if (byId !== undefined) {
      out.set(listing.listingUid, { assetId: byId, kind: 'listing-id', score: 1 });
      claimed.add(byId);
      continue;
    }
    const words = titleWords(listing.title);
    const exact = words.length > 0 ? byKey.get(words.join('')) : undefined;
    if (exact !== undefined) {
      const kind: FabMatchKind = words.length >= 2 ? 'same-name' : 'short-name';
      out.set(listing.listingUid, { assetId: exact, kind, score: kind === 'same-name' ? 1 : 0.5 });
      if (kind === 'same-name') claimed.add(exact);
      continue;
    }
    pending.push(listing);
  }

  // Close names last, and only onto packs no stronger match already took:
  // a folder that is exactly one listing must not also be "maybe" another.
  for (const listing of pending) {
    const words = titleWords(listing.title);
    if (words.length < 2) continue;
    const bag = new Set(words);
    const key = words.join('');
    const seen = new Set<Indexed>();
    let best: { id: number; score: number } | null = null;
    for (const w of bag) {
      for (const entry of byWord.get(w) ?? []) {
        if (seen.has(entry) || claimed.has(entry.asset.id)) continue;
        seen.add(entry);
        let shared = 0;
        for (const x of bag) if (entry.words.has(x)) shared += 1;
        if (shared < 2) continue;
        const union = bag.size + entry.words.size - shared;
        const jaccard = shared / union;
        if (jaccard < 0.5) continue;
        const score = 0.6 * jaccard + 0.4 * dice(key, entry.key);
        if (score >= CLOSE_NAME_THRESHOLD && (!best || score > best.score)) {
          best = { id: entry.asset.id, score };
        }
      }
    }
    if (best) {
      out.set(listing.listingUid, {
        assetId: best.id,
        kind: 'close-name',
        score: Math.round(Math.min(best.score, 0.99) * 100) / 100,
      });
    }
  }

  return out;
}
