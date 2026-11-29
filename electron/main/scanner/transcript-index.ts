import { readFile, stat } from 'node:fs/promises';
import type { Database } from 'better-sqlite3';
import { coursesRepo } from '../db/repos';
import { parseCues } from './course-manifest';
import { decodeSubtitle } from './subtitles';

/**
 * Bump when `parseCues` or `decodeSubtitle` changes what they produce, so
 * every sidecar is re-indexed once on the next scan.
 */
export const TRANSCRIPT_FORMAT = 1;

/**
 * What a sidecar looks like on disk, for skipping unchanged ones. ctime is in
 * it because size and mtime alone can match after a rewrite: a copy or unzip
 * that keeps timestamps, or a 2-second FAT clock. Nothing can set ctime back,
 * so any content write changes it (a rename or chmod does too, which only
 * costs one re-index).
 */
export function transcriptSignatureOf(size: number, mtimeMs: number, ctimeMs: number): string {
  return `v${TRANSCRIPT_FORMAT}:${size}:${Math.trunc(mtimeMs)}:${Math.trunc(ctimeMs)}`;
}

export interface SubtitleFile {
  readonly relPath: string;
  readonly absPath: string;
}

/**
 * Parse a course's subtitle sidecars into `transcript_cues`. Call after the
 * manifest commit so each sidecar has a `course_files` row to attach cues to.
 *
 * A sidecar whose size and timestamps match what was indexed last time
 * is skipped without being read. Every re-scan used to rewrite every cue in the
 * library, and the FTS index with it.
 */
export async function indexCourseSubtitles(
  db: Database,
  assetId: number,
  subtitles: readonly SubtitleFile[],
): Promise<{ cues: number; unchanged: number }> {
  let cues = 0;
  let unchanged = 0;
  if (subtitles.length === 0) return { cues, unchanged };
  const fileIdOf = db.prepare('SELECT id FROM course_files WHERE asset_id = ? AND rel_path = ?');
  for (const sub of subtitles) {
    const fileRow = fileIdOf.get(assetId, sub.relPath) as { id: number } | undefined;
    if (!fileRow) continue;
    try {
      const st = await stat(sub.absPath);
      const signature = transcriptSignatureOf(st.size, st.mtimeMs, st.ctimeMs);
      if (coursesRepo.transcriptSignature(db, fileRow.id) === signature) {
        unchanged += 1;
        continue;
      }
      const text = decodeSubtitle(await readFile(sub.absPath));
      // An empty result still replaces: lesson ids survive re-scans, so a
      // sidecar that no longer holds any cues must not keep its old ones.
      const parsed = parseCues(text);
      db.exec('BEGIN');
      try {
        coursesRepo.replaceTranscript(db, fileRow.id, parsed, signature);
        db.exec('COMMIT');
        cues += parsed.length;
      } catch {
        db.exec('ROLLBACK');
      }
    } catch {
      // Unreadable subtitle: skip this one, keep the course. Its signature is
      // left as it was, so the next scan tries again.
    }
  }
  return { cues, unchanged };
}
