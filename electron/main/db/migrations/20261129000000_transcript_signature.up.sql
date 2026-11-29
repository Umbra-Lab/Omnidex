-- What a subtitle sidecar looked like when its cues were last indexed:
-- parser version, byte size and modification time. A re-scan that finds the
-- same signature skips reading and re-parsing the file. NULL means not yet
-- indexed under this scheme, so every sidecar is indexed once more after this
-- migration. A later migration that rebuilds transcript_cues must reset it.
ALTER TABLE course_files ADD COLUMN transcript_signature TEXT;
