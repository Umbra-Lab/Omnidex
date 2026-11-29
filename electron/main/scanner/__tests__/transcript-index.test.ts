import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedAsset } from '../../db/repos/__tests__/fixtures/test-db';
import { replaceCourseManifest, transcriptSignature } from '../../db/repos/courses';
import { indexCourseSubtitles, transcriptSignatureOf } from '../transcript-index';

/**
 * A re-scan used to re-read and re-index every subtitle in the library. Now a
 * sidecar is skipped when its size and modification time match what was
 * indexed, and re-indexed as soon as either changes.
 */
let db: Database;
let dir: string;
let courseId: number;

const SRT_A = '1\n00:00:01,000 --> 00:00:02,000\nenable Nanite\n';
const SRT_B =
  '1\n00:00:01,000 --> 00:00:02,000\nbake the lighting\n\n2\n00:00:03,000 --> 00:00:04,000\nthen build\n';

const cueTexts = () =>
  (
    db.prepare('SELECT text FROM transcript_cues ORDER BY start_ms').all() as { text: string }[]
  ).map((r) => r.text);

function sidecar(content: string, mtime: Date): { relPath: string; absPath: string } {
  const absPath = join(dir, 'lesson.srt');
  writeFileSync(absPath, content);
  utimesSync(absPath, mtime, mtime);
  return { relPath: 'lesson.srt', absPath };
}

beforeEach(() => {
  db = createTestDb();
  db.exec(`
    CREATE TABLE course_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id INTEGER NOT NULL,
      rel_path TEXT NOT NULL, abs_path TEXT NOT NULL, kind TEXT NOT NULL,
      chapter TEXT, order_index INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      transcript_signature TEXT,
      UNIQUE (asset_id, rel_path));
    CREATE TABLE transcript_cues (
      id INTEGER PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES course_files (id) ON DELETE CASCADE,
      start_ms INTEGER NOT NULL, text TEXT NOT NULL);
  `);
  dir = mkdtempSync(join(tmpdir(), 'omnidex-transcripts-'));
  courseId = seedAsset(db, { name: 'Course', file_path: dir, content_format: 'course' });
  replaceCourseManifest(db, courseId, [
    {
      relPath: 'lesson.srt',
      absPath: join(dir, 'lesson.srt'),
      kind: 'subtitle',
      chapter: null,
      orderIndex: 0,
      sizeBytes: 0,
      durationSeconds: null,
    },
  ]);
});

afterEach(() => {
  (db as unknown as { close: () => void }).close();
  rmSync(dir, { recursive: true, force: true });
});

const fileId = () => (db.prepare('SELECT id FROM course_files').get() as { id: number }).id;

describe('indexCourseSubtitles', () => {
  it('indexes a new sidecar and stores its signature', async () => {
    const sub = sidecar(SRT_A, new Date('2026-01-01T00:00:00Z'));
    expect(await indexCourseSubtitles(db, courseId, [sub])).toEqual({ cues: 1, unchanged: 0 });
    expect(cueTexts()).toEqual(['enable Nanite']);
    const st = statSync(sub.absPath);
    expect(transcriptSignature(db, fileId())).toBe(
      transcriptSignatureOf(SRT_A.length, Date.parse('2026-01-01T00:00:00Z'), st.ctimeMs),
    );
  });

  it('skips an unchanged sidecar on the next scan', async () => {
    const sub = sidecar(SRT_A, new Date('2026-01-01T00:00:00Z'));
    await indexCourseSubtitles(db, courseId, [sub]);
    const before = db.prepare('SELECT id FROM transcript_cues').all();

    expect(await indexCourseSubtitles(db, courseId, [sub])).toEqual({ cues: 0, unchanged: 1 });
    // Same rows, not deleted and re-inserted.
    expect(db.prepare('SELECT id FROM transcript_cues').all()).toEqual(before);
  });

  it('still skips after a re-scan rewrites the manifest', async () => {
    const sub = sidecar(SRT_A, new Date('2026-01-01T00:00:00Z'));
    await indexCourseSubtitles(db, courseId, [sub]);
    // The manifest upsert must keep the signature on the surviving row.
    replaceCourseManifest(db, courseId, [
      {
        ...sub,
        kind: 'subtitle',
        chapter: null,
        orderIndex: 0,
        sizeBytes: SRT_A.length,
        durationSeconds: null,
      },
    ]);
    expect(await indexCourseSubtitles(db, courseId, [sub])).toEqual({ cues: 0, unchanged: 1 });
  });

  it('re-indexes a rewrite that restores the old size and mtime', async () => {
    const mtime = new Date('2026-01-01T00:00:00Z');
    await indexCourseSubtitles(db, courseId, [sidecar(SRT_A, mtime)]);
    // A copy that keeps timestamps: same size, same mtime, new content.
    await new Promise((r) => setTimeout(r, 20));
    const same = SRT_A.replace('Nanite', 'Lumen!');
    await indexCourseSubtitles(db, courseId, [sidecar(same, mtime)]);
    expect(cueTexts()).toEqual(['enable Lumen!']);
  });

  it('re-indexes when the sidecar is rewritten', async () => {
    await indexCourseSubtitles(db, courseId, [sidecar(SRT_A, new Date('2026-01-01T00:00:00Z'))]);
    const sub = sidecar(SRT_B, new Date('2026-01-02T00:00:00Z'));
    expect(await indexCourseSubtitles(db, courseId, [sub])).toEqual({ cues: 2, unchanged: 0 });
    expect(cueTexts()).toEqual(['bake the lighting', 'then build']);
  });

  it('re-indexes a same-size rewrite with a new modification time', async () => {
    await indexCourseSubtitles(db, courseId, [sidecar(SRT_A, new Date('2026-01-01T00:00:00Z'))]);
    const same = SRT_A.replace('Nanite', 'Lumen!');
    expect(same.length).toBe(SRT_A.length);
    await indexCourseSubtitles(db, courseId, [sidecar(same, new Date('2026-01-03T00:00:00Z'))]);
    expect(cueTexts()).toEqual(['enable Lumen!']);
  });

  it('leaves the signature alone when the sidecar cannot be read, so it is retried', async () => {
    const missing = { relPath: 'lesson.srt', absPath: join(dir, 'lesson.srt') };
    expect(await indexCourseSubtitles(db, courseId, [missing])).toEqual({ cues: 0, unchanged: 0 });
    expect(transcriptSignature(db, fileId())).toBeNull();
  });

  it('ignores a sidecar with no manifest row', async () => {
    const stray = { relPath: 'other.srt', absPath: join(dir, 'other.srt') };
    writeFileSync(stray.absPath, SRT_A);
    expect(await indexCourseSubtitles(db, courseId, [stray])).toEqual({ cues: 0, unchanged: 0 });
    expect(cueTexts()).toEqual([]);
  });
});
