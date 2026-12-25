-- Keep the whole Fab account library, and say which listings are on this PC.
--
-- `fab_library_items` was created in April and never written: `enrichFab`
-- fetched the account library, flagged the assets whose title matched exactly,
-- and threw the rest away. One real account holds 792 Fab listings, and about
-- 26 of them match a pack folder on disk; the other ~720 are owned but not
-- downloaded, and Omnidex had nowhere to show them.
--
-- The new columns carry what the Library needs to show a listing next to the
-- local packs: what it is, where it lives on Fab, and which scanned asset (if
-- any) is the same pack. `match_kind` says how that was decided, because a
-- listing-id match and a "similar folder name" guess deserve different trust:
--   listing-id   the asset already carries this Fab listing id
--   same-name    folder name and listing title are the same once normalised
--   short-name   same normalised name, but one word long (too common to trust)
--   close-name   most words shared; shown as "maybe", never as owned-on-disk
-- `is_downloaded` stays the single "on this PC" flag: 1 only for the first two.

ALTER TABLE fab_library_items ADD COLUMN listing_type TEXT;
ALTER TABLE fab_library_items ADD COLUMN asset_formats TEXT;
ALTER TABLE fab_library_items ADD COLUMN engine_versions TEXT;
ALTER TABLE fab_library_items ADD COLUMN fab_url TEXT;
ALTER TABLE fab_library_items ADD COLUMN added_at TEXT;
ALTER TABLE fab_library_items ADD COLUMN source TEXT;
ALTER TABLE fab_library_items ADD COLUMN matched_asset_id INTEGER
  REFERENCES assets(id) ON DELETE SET NULL;
ALTER TABLE fab_library_items ADD COLUMN match_kind TEXT;
ALTER TABLE fab_library_items ADD COLUMN match_score REAL;

CREATE INDEX IF NOT EXISTS idx_fab_library_match_kind ON fab_library_items(match_kind);
CREATE INDEX IF NOT EXISTS idx_fab_library_matched_asset ON fab_library_items(matched_asset_id);
