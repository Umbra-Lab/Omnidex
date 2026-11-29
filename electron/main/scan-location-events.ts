/**
 * A counter bumped whenever the set of scan locations changes (added, removed,
 * switched on or off, moved). Anything that caches per-location state, such as
 * the `omnidex-asset://` file allowlist in `index.ts`, compares its snapshot
 * against this and rebuilds when it moves.
 *
 * The allowlist used to rebuild only on a miss, which picks up a folder that
 * was added but never forgets one that was removed or switched off: files
 * under it stayed readable until the app restarted.
 */
let generation = 0;

export function scanLocationsChanged(): void {
  generation += 1;
}

export function scanLocationsGeneration(): number {
  return generation;
}

/**
 * A cache of the asset-protocol allowlist that rebuilds when scan locations
 * change. `afterMiss` covers the one change no write announces: a folder that
 * was missing when the list was built (an unplugged drive) and is back. It
 * rebuilds at most once per `missRebuildMs`, because a folder that is switched
 * off keeps its assets listed and a grid of their thumbnails would otherwise
 * rebuild the list, a DB query and a realpath per folder, on every 403.
 */
export function createRootsCache(
  build: () => string[],
  opts: { generation?: () => number; now?: () => number; missRebuildMs?: number } = {},
): { get(): string[]; afterMiss(): string[] } {
  const generationOf = opts.generation ?? scanLocationsGeneration;
  const now = opts.now ?? Date.now;
  const missRebuildMs = opts.missRebuildMs ?? 5_000;
  let cache: { roots: string[]; generation: number } | null = null;
  let lastMissRebuild = Number.NEGATIVE_INFINITY;

  const rebuild = (): string[] => {
    cache = { roots: build(), generation: generationOf() };
    return cache.roots;
  };

  return {
    get() {
      if (cache?.generation !== generationOf()) return rebuild();
      return cache.roots;
    },
    afterMiss() {
      const t = now();
      if (cache?.generation !== generationOf() || t - lastMissRebuild >= missRebuildMs) {
        lastMissRebuild = t;
        return rebuild();
      }
      return cache.roots;
    },
  };
}
