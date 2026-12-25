import { describe, expect, it } from 'vitest';
import { matchFabListings, titleKey, titleWords } from '../library-match';

describe('titleWords', () => {
  it('drops engine and pack version tags', () => {
    expect(titleWords('Arcade Space Shooter Template 5.3')).toEqual([
      'arcade',
      'space',
      'shooter',
      'template',
    ]);
    expect(titleKey('Sci-Fi Door Pack UE5')).toBe(titleKey('SciFi Door'));
    expect(titleKey('Modular Ruins V2 (4.27+)')).toBe(titleKey('Modular Ruins'));
  });

  it('folds accents, ampersands and camelCase', () => {
    expect(titleKey('Café & Bar Props')).toBe(titleKey('Cafe and Bar Props'));
    expect(titleKey('ParagonKwang')).toBe(titleKey('Paragon Kwang'));
  });

  it('returns nothing for empty input', () => {
    expect(titleWords(null)).toEqual([]);
    expect(titleKey('')).toBe('');
  });
});

describe('matchFabListings', () => {
  const assets = [
    { id: 1, name: 'Arcade Space Shooter Template 5.3' },
    { id: 2, name: 'Advanced7bcd6a7df627V2', listingIds: [null, 'uid-puzzle'] },
    { id: 3, name: 'Inventory' },
    { id: 4, name: 'Medieval Village Kit Megapack' },
    { id: 5, name: 'Totally Different Thing' },
  ];

  it('trusts a stored listing id over any name', () => {
    const m = matchFabListings(
      [{ listingUid: 'uid-puzzle', title: 'Advanced Puzzle Constructor' }],
      assets,
    );
    expect(m.get('uid-puzzle')).toEqual({ assetId: 2, kind: 'listing-id', score: 1 });
  });

  it('matches the same name once versions are stripped', () => {
    const m = matchFabListings(
      [{ listingUid: 'a', title: 'Arcade Space Shooter Template' }],
      assets,
    );
    expect(m.get('a')).toMatchObject({ assetId: 1, kind: 'same-name' });
  });

  it('marks a one-word name as too common to trust', () => {
    const m = matchFabListings([{ listingUid: 'inv', title: 'Inventory' }], assets);
    expect(m.get('inv')?.kind).toBe('short-name');
  });

  it('offers a close name only as a maybe, and leaves strangers unmatched', () => {
    const m = matchFabListings(
      [
        { listingUid: 'v', title: 'Medieval Village Kit' },
        { listingUid: 'x', title: 'Space Station Interior' },
      ],
      assets,
    );
    expect(m.get('v')).toMatchObject({ assetId: 4, kind: 'close-name' });
    expect(m.get('v')?.score).toBeLessThan(1);
    expect(m.has('x')).toBe(false);
  });

  it('does not hand a folder that is exactly one listing to another as a maybe', () => {
    const m = matchFabListings(
      [
        { listingUid: 'exact', title: 'Arcade Space Shooter Template' },
        { listingUid: 'near', title: 'Arcade Space Shooter Template Deluxe' },
      ],
      assets,
    );
    expect(m.get('exact')?.kind).toBe('same-name');
    expect(m.has('near')).toBe(false);
  });

  it('needs at least two shared words for a close name', () => {
    const m = matchFabListings([{ listingUid: 't', title: 'Totally Unrelated' }], assets);
    expect(m.has('t')).toBe(false);
  });
});

describe('matchFabListings folder names', () => {
  it('uses the folder name when the resolved name is a truncated project name', () => {
    const m = matchFabListings(
      [{ listingUid: 'a', title: 'Arcade Space Shooter Template' }],
      [
        {
          id: 9,
          name: 'ArcadeSpaceShooterTemplat',
          filePath: 'E:\\Organized\\Complete Projects\\Arcade Space Shooter Template 5.3',
        },
      ],
    );
    expect(m.get('a')).toMatchObject({ assetId: 9, kind: 'same-name' });
  });

  it('a one-word category folder above the pack is never a match', () => {
    const m = matchFabListings(
      [{ listingUid: 'b', title: 'Blueprints' }],
      [{ id: 3, name: 'StarSphere', filePath: 'E:\\Organized\\Blueprints\\StarSphere' }],
    );
    expect(m.has('b')).toBe(false);
  });
});
