import type { Database } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  lastPlayed,
  listCourseFiles,
  replaceCourseManifest,
  replaceTranscript,
  searchTranscripts,
  setProgress,
  subtitlePathForVideo,
} from '../courses';
import { createTestDb, seedAsset } from './fixtures/test-db';

let db: Database;
let courseId: number;

const file = (relPath: string, kind: string, chapter: string | null, order = 0) => ({
  relPath,
  absPath: `C:/c/${relPath}`,
  kind,
  chapter,
  orderIndex: order,
  sizeBytes: 100,
  durationSeconds: kind === 'video' ? 60 : null,
});

beforeEach(() => {
  db = createTestDb();
  db.exec(`
    CREATE TABLE course_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id INTEGER NOT NULL,
      rel_path TEXT NOT NULL, abs_path TEXT NOT NULL, kind TEXT NOT NULL,
      chapter TEXT, order_index INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      transcript_signature TEXT,
      UNIQUE (asset_id, rel_path),
      FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE);
    CREATE TABLE course_progress (
      file_id INTEGER PRIMARY KEY, position_seconds REAL NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (file_id) REFERENCES course_files(id) ON DELETE CASCADE);
    CREATE TABLE transcript_cues (
      id INTEGER PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES course_files (id) ON DELETE CASCADE,
      start_ms INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE INDEX transcript_cues_file ON transcript_cues (file_id, start_ms);
    CREATE VIRTUAL TABLE transcript_fts USING fts5(
      text, content='transcript_cues', content_rowid='id', tokenize='porter unicode61');
    CREATE TRIGGER transcript_cues_ai AFTER INSERT ON transcript_cues BEGIN
      INSERT INTO transcript_fts (rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER transcript_cues_ad AFTER DELETE ON transcript_cues BEGIN
      INSERT INTO transcript_fts (transcript_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
  `);
  courseId = seedAsset(db, { name: 'Course', file_path: '/c', content_format: 'course' });
});

afterEach(() => {
  (db as unknown as { close: () => void }).close();
});

describe('listCourseFiles ordering', () => {
  it('sorts chapters numerically, not lexically', () => {
    replaceCourseManifest(db, courseId, [
      file('11 - Elevator/a.mp4', 'video', '11 - Elevator'),
      file('2 - Basics/a.mp4', 'video', '2 - Basics'),
      file('10 - Platform/a.mp4', 'video', '10 - Platform'),
      file('1 - Intro/a.mp4', 'video', '1 - Intro'),
    ]);
    // COLLATE NOCASE would give 1, 10, 11, 2 — which is what the app showed.
    expect(listCourseFiles(db, courseId).map((f) => f.chapter)).toEqual([
      '1 - Intro',
      '2 - Basics',
      '10 - Platform',
      '11 - Elevator',
    ]);
  });

  it('puts root-level files before any chapter', () => {
    replaceCourseManifest(db, courseId, [
      file('01 - Ch/a.mp4', 'video', '01 - Ch'),
      file('README.pdf', 'doc', null),
    ]);
    expect(listCourseFiles(db, courseId)[0].rel_path).toBe('README.pdf');
  });

  it('orders lessons inside a chapter by the author numbering', () => {
    replaceCourseManifest(db, courseId, [
      file('c/10 - Ten.mp4', 'video', 'c', 10),
      file('c/2 - Two.mp4', 'video', 'c', 2),
      file('c/1 - One.mp4', 'video', 'c', 1),
    ]);
    expect(listCourseFiles(db, courseId).map((f) => f.rel_path)).toEqual([
      'c/1 - One.mp4',
      'c/2 - Two.mp4',
      'c/10 - Ten.mp4',
    ]);
  });

  it('keeps each subfolder of a chapter together, files directly in it first', () => {
    // A chapter is the section folder, so its Videos/ and Exercises/ share it.
    // Sorting only by the filename number would interleave them.
    replaceCourseManifest(db, courseId, [
      file('01 - Intro/Videos/02 - Setup.mp4', 'video', '01 - Intro', 2),
      file('01 - Intro/Exercises/03 - Again.mp4', 'video', '01 - Intro', 3),
      file('01 - Intro/Exercises/01 - Try.mp4', 'video', '01 - Intro', 1),
      file('01 - Intro/Videos/01 - Hi.mp4', 'video', '01 - Intro', 1),
      file('01 - Intro/09 - Overview.mp4', 'video', '01 - Intro', 9),
    ]);
    expect(listCourseFiles(db, courseId).map((f) => f.rel_path)).toEqual([
      '01 - Intro/09 - Overview.mp4',
      '01 - Intro/Exercises/01 - Try.mp4',
      '01 - Intro/Exercises/03 - Again.mp4',
      '01 - Intro/Videos/01 - Hi.mp4',
      '01 - Intro/Videos/02 - Setup.mp4',
    ]);
  });

  it('flags a video that has a subtitle sidecar with the same stem', () => {
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/01 - A.srt', 'subtitle', 'c'),
      file('c/02 - B.mp4', 'video', 'c'),
    ]);
    const byName = Object.fromEntries(listCourseFiles(db, courseId).map((f) => [f.rel_path, f]));
    expect(byName['c/01 - A.mp4'].has_subtitle).toBe(1);
    expect(byName['c/02 - B.mp4'].has_subtitle).toBe(0);
  });
});

describe('subtitle pairing for names ending in a two-letter word', () => {
  it('flags and serves Intro.UE.srt for Intro.UE.mp4', () => {
    replaceCourseManifest(db, courseId, [
      file('c/Intro.UE.mp4', 'video', 'c'),
      file('c/Intro.UE.srt', 'subtitle', 'c'),
    ]);
    const video = listCourseFiles(db, courseId).find((f) => f.kind === 'video');
    expect(video?.has_subtitle).toBe(1);
    expect(subtitlePathForVideo(db, video?.id as number)).toBe('C:/c/c/Intro.UE.srt');
  });
});

describe('subtitlePathForVideo', () => {
  const videoId = () => listCourseFiles(db, courseId).find((f) => f.kind === 'video')?.id as number;

  it('prefers the English translation over the native sidecar', () => {
    // A Russian lesson Whisper transcribed to `.srt` and then translated to
    // `.en.srt`. Inserted native-first so DB order alone would pick the wrong one.
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/01 - A.mp4.srt', 'subtitle', 'c'),
      file('c/01 - A.mp4.en.srt', 'subtitle', 'c'),
    ]);
    expect(subtitlePathForVideo(db, videoId())).toBe('C:/c/c/01 - A.mp4.en.srt');
  });

  it('falls back to the only sidecar when there is no English one', () => {
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/01 - A.mp4.srt', 'subtitle', 'c'),
    ]);
    expect(subtitlePathForVideo(db, videoId())).toBe('C:/c/c/01 - A.mp4.srt');
  });

  it('returns null for a video with no sidecar', () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);
    expect(subtitlePathForVideo(db, videoId())).toBeNull();
  });
});

describe('transcript index', () => {
  const seedLesson = () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);
    return listCourseFiles(db, courseId)[0].id;
  };
  const hits = (q: string) => searchTranscripts(db, q).map((h) => h.text);

  it('indexes cues so they are searchable', () => {
    replaceTranscript(db, seedLesson(), [{ startMs: 0, text: 'enable Nanite on the mesh' }]);
    expect(hits('nanite')).toEqual(['enable Nanite on the mesh']);
  });

  it('drops the previous cues when a lesson is re-transcribed', () => {
    const id = seedLesson();
    replaceTranscript(db, id, [{ startMs: 0, text: 'the old wrong transcript' }]);
    replaceTranscript(db, id, [{ startMs: 0, text: 'the new correct transcript' }]);
    // An external-content index does not clean itself up; without the delete
    // trigger the stale row stays matchable forever.
    expect(hits('wrong')).toEqual([]);
    expect(hits('correct')).toEqual(['the new correct transcript']);
  });

  it('reclaims cues when the lesson is pruned', () => {
    replaceTranscript(db, seedLesson(), [{ startMs: 0, text: 'orphan me' }]);
    // Cues used to live in a virtual table that could not carry a foreign key,
    // so a lesson that left the manifest stranded its cues — once 60% of the
    // live index. The foreign key now takes them with the lesson.
    replaceCourseManifest(db, courseId, [file('c/02 - B.mp4', 'video', 'c')]);
    expect(hits('orphan')).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM transcript_cues').get()).toEqual({ n: 0 });
  });
});

describe('replaceCourseManifest', () => {
  it('carries playback position across a re-scan', () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);
    const id = listCourseFiles(db, courseId)[0].id;
    setProgress(db, id, 42.5, false);

    // Re-scan rebuilds the manifest; how far you got must survive it.
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/02 - B.mp4', 'video', 'c'),
    ]);
    const again = listCourseFiles(db, courseId).find((f) => f.rel_path === 'c/01 - A.mp4');
    expect(again?.position_seconds).toBe(42.5);
  });

  it('keeps when each lesson was last played, so Resume stays on the same lesson', () => {
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/02 - B.mp4', 'video', 'c'),
    ]);
    const [a, b] = listCourseFiles(db, courseId);
    setProgress(db, a.id, 10, false);
    setProgress(db, b.id, 20, false);
    // B was watched a day ago, A a week ago.
    const stamp = db.prepare('UPDATE course_progress SET updated_at = ? WHERE file_id = ?');
    stamp.run('2026-01-01 10:00:00', a.id);
    stamp.run('2026-01-07 10:00:00', b.id);
    expect(lastPlayed(db)?.rel_path).toBe('c/02 - B.mp4');

    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/02 - B.mp4', 'video', 'c'),
    ]);

    expect(lastPlayed(db)?.rel_path).toBe('c/02 - B.mp4');
    const stamps = db
      .prepare(
        `SELECT f.rel_path, p.updated_at FROM course_progress p
           JOIN course_files f ON f.id = p.file_id ORDER BY f.rel_path`,
      )
      .all();
    expect(stamps).toEqual([
      { rel_path: 'c/01 - A.mp4', updated_at: '2026-01-01 10:00:00' },
      { rel_path: 'c/02 - B.mp4', updated_at: '2026-01-07 10:00:00' },
    ]);
  });

  it('keeps the id of each lesson, so the player and its saves survive a scan mid-lesson', () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);
    const id = listCourseFiles(db, courseId)[0].id;
    replaceTranscript(db, id, [{ startMs: 0, text: 'enable Nanite on the mesh' }]);

    replaceCourseManifest(db, courseId, [
      file('c/00 - Intro.mp4', 'video', 'c'),
      file('c/01 - A.mp4', 'video', 'c'),
    ]);

    expect(listCourseFiles(db, courseId).find((f) => f.rel_path === 'c/01 - A.mp4')?.id).toBe(id);
    // The save the player makes with the id it already holds still lands.
    expect(() => setProgress(db, id, 30, false)).not.toThrow();
    expect(searchTranscripts(db, 'nanite').map((h) => h.file_id)).toEqual([id]);
  });

  it('updates what changed about a lesson that stayed', () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c', 1)]);
    replaceCourseManifest(db, courseId, [
      {
        ...file('c/01 - A.mp4', 'video', 'c', 5),
        absPath: 'D:/moved/c/01 - A.mp4',
        sizeBytes: 999,
      },
    ]);
    const row = db.prepare('SELECT abs_path, order_index, size_bytes FROM course_files').get();
    expect(row).toEqual({ abs_path: 'D:/moved/c/01 - A.mp4', order_index: 5, size_bytes: 999 });
  });

  it('drops a lesson that is gone, with its progress, and leaves other courses alone', () => {
    const other = seedAsset(db, { name: 'Other', file_path: '/o', content_format: 'course' });
    replaceCourseManifest(db, other, [file('c/01 - A.mp4', 'video', 'c')]);
    replaceCourseManifest(db, courseId, [
      file('c/01 - A.mp4', 'video', 'c'),
      file('c/02 - B.mp4', 'video', 'c'),
    ]);
    const b = listCourseFiles(db, courseId).find((f) => f.rel_path === 'c/02 - B.mp4');
    setProgress(db, b?.id ?? 0, 10, false);

    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);

    expect(listCourseFiles(db, courseId).map((f) => f.rel_path)).toEqual(['c/01 - A.mp4']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM course_progress').get()).toEqual({ n: 0 });
    expect(listCourseFiles(db, other)).toHaveLength(1);
  });

  it('empties the manifest when the course has no files left', () => {
    replaceCourseManifest(db, courseId, [file('c/01 - A.mp4', 'video', 'c')]);
    replaceCourseManifest(db, courseId, []);
    expect(listCourseFiles(db, courseId)).toEqual([]);
  });

  it('handles a course with more files than SQLite allows bound parameters', () => {
    const many = Array.from({ length: 33_000 }, (_, i) => file(`c/${i}.srt`, 'subtitle', 'c'));
    replaceCourseManifest(db, courseId, many);
    replaceCourseManifest(db, courseId, many.slice(1));
    expect((db.prepare('SELECT COUNT(*) AS n FROM course_files').get() as { n: number }).n).toBe(
      32_999,
    );
  });
});
