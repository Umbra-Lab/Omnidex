import { describe, expect, it } from 'vitest';
import {
  createRootsCache,
  scanLocationsChanged,
  scanLocationsGeneration,
} from '../scan-location-events';

/**
 * The asset-protocol allowlist cache. It used to rebuild only on a miss, so a
 * removed or switched-off folder stayed readable until a restart.
 */
function harness() {
  let roots = ['/user-data', '/lib/vault'];
  let builds = 0;
  let generation = 0;
  let t = 0;
  const cache = createRootsCache(
    () => {
      builds += 1;
      return [...roots];
    },
    { generation: () => generation, now: () => t, missRebuildMs: 5_000 },
  );
  return {
    cache,
    builds: () => builds,
    setRoots: (r: string[]) => {
      roots = r;
    },
    change: () => {
      generation += 1;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('createRootsCache', () => {
  it('builds once and serves from cache while nothing changes', () => {
    const h = harness();
    expect(h.cache.get()).toEqual(['/user-data', '/lib/vault']);
    h.cache.get();
    expect(h.builds()).toBe(1);
  });

  it('drops a removed folder as soon as scan locations change', () => {
    const h = harness();
    h.cache.get();
    h.setRoots(['/user-data']); // the vault is removed or switched off
    h.change();
    expect(h.cache.get()).toEqual(['/user-data']);
  });

  it('rebuilds on a miss at most once per interval', () => {
    const h = harness();
    h.cache.get();
    h.cache.afterMiss();
    h.cache.afterMiss();
    h.cache.afterMiss();
    expect(h.builds()).toBe(2); // one forced rebuild, then throttled
    h.advance(5_000);
    h.cache.afterMiss();
    expect(h.builds()).toBe(3);
  });

  it('picks up a folder back on disk through a miss', () => {
    const h = harness();
    h.setRoots(['/user-data']); // drive unplugged at build time
    h.cache.get();
    h.setRoots(['/user-data', '/lib/vault']);
    expect(h.cache.afterMiss()).toContain('/lib/vault');
  });

  it('a miss right after a change still sees the change', () => {
    const h = harness();
    h.cache.afterMiss(); // uses up the throttle window
    h.setRoots(['/user-data']);
    h.change();
    expect(h.cache.afterMiss()).toEqual(['/user-data']);
  });
});

describe('scanLocationsChanged', () => {
  it('moves the generation', () => {
    const before = scanLocationsGeneration();
    scanLocationsChanged();
    expect(scanLocationsGeneration()).toBe(before + 1);
  });
});
