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
