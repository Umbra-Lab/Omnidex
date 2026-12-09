import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Database } from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../db/migrator';
import { startOracle } from './oracle-fixtures';

// get_course_arc over stdio, against the real migrated schema.

describe('Oracle get_course_arc', () => {
  let dir: string;
  let server: ReturnType<typeof startOracle>;
  const ids: Record<string, number> = {};
  const arc = async (args: Record<string, unknown>) =>
    (await server.call('get_course_arc', args)).content[0].text as string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'oracle-arc-'));
    const dbPath = join(dir, 'omnidex.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=wal');
    runMigrations(db as unknown as Database, {
      migrationsDir: resolve('electron/main/db/migrations'),
    });
    db.exec(
      "INSERT INTO scan_locations (id, name, path, created_date) VALUES (1, 'Courses', 'D:/Courses', '2026-01-01')",
    );
    const course = db.prepare(
      "INSERT INTO assets (name, file_path, asset_type, file_size, created_date, modified_date, scan_location_id, content_format) VALUES (?, ?, 'folder', 1, '2026-01-01', '2026-01-01', 1, 'course')",
    );
    const niagara = Number(course.run('Niagara VFX', 'D:/Courses/Niagara VFX').lastInsertRowid);
    const basics = Number(
      course.run('Blender Basics', 'D:/Courses/Blender Basics').lastInsertRowid,
    );
    const flat = Number(course.run('Flat Course', 'D:/Courses/Flat Course').lastInsertRowid);
    const file = db.prepare(
      'INSERT INTO course_files (asset_id, rel_path, abs_path, kind, chapter, order_index, duration_seconds) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const add = (asset: number, root: string, rel: string, kind: string, order = 0, secs = 0) => {
      const chapter = rel.includes('/') ? rel.split('/')[0] : null;
      const abs = `${root}\\${rel.replaceAll('/', '\\')}`;
      const id = Number(
        file.run(asset, rel, abs, kind, chapter, order, secs || null).lastInsertRowid,
      );
      ids[rel] = id;
      return id;
    };
    const root = 'D:\\Courses\\Niagara VFX';
    // Out of name order on purpose: order_index decides, as the Learn list does.
    add(niagara, root, '16 - Fire Slash/003 Final touches.mp4', 'video', 3, 840);
    add(niagara, root, '16 - Fire Slash/001 Intro to fire slash.mp4', 'video', 1, 30);
    add(niagara, root, '16 - Fire Slash/002 Building the mesh.mp4', 'video', 2, 600);
    // Three subtitle naming conventions; lesson 3 has none.
    add(niagara, root, '16 - Fire Slash/001 Intro to fire slash.mp4.srt', 'subtitle', 1);
    add(niagara, root, '16 - Fire Slash/002 Building the mesh.en_US.vtt', 'subtitle', 2);
    add(niagara, root, '16 - Fire Slash/Fire_Slash_Finished/Saved/AutoScreenshot.png', 'doc');
    add(niagara, root, '17 - Intro 100%_done/001 Welcome.mp4', 'video', 1, 60);
    // A section with lessons in a subfolder, and lesson names that end like a language tag.
    add(niagara, root, '18 - Ice Wall/001 Start.mp4', 'video', 1, 60);
    add(niagara, root, '18 - Ice Wall/002 Mesh v2.fx.mp4', 'video', 2, 60);
    add(niagara, root, '18 - Ice Wall/002 Mesh v2.fx.srt', 'subtitle', 2);
    add(niagara, root, '18 - Ice Wall/003 Export.to.UE.mp4', 'video', 3, 60);
    add(niagara, root, '18 - Ice Wall/003 Export.to.UE.srt', 'subtitle', 3);
    add(niagara, root, '18 - Ice Wall/Bonus/001 Extra.mp4', 'video', 1, 60);
    add(basics, 'D:\\Courses\\Blender Basics', '01 - Intro/001 Hello.mp4', 'video', 1, 60);
    add(flat, 'D:\\Courses\\Flat Course', '001 Only lesson.mp4', 'video', 1, 120);
    db.prepare('INSERT INTO transcript_cues (file_id, start_ms, text) VALUES (?, 0, ?)').run(
      ids['16 - Fire Slash/001 Intro to fire slash.mp4.srt'],
      'Today we build a fire slash.',
    );
    db.close();
    server = startOracle({ ORACLE_DB: dbPath });
  });

  afterAll(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lays out a section in teaching order with a transcript id per lesson', async () => {
    const text = await arc({ section: 'fire slash' });
    const lines = text.split('\n');
    expect(lines[0]).toBe('Niagara VFX — 16 - Fire Slash  (3 lessons, 0.4 h)');
    expect(lines[1]).toBe('DIR: D:\\Courses\\Niagara VFX\\16 - Fire Slash');
    const lessons = lines.filter((l) => /^\s+\d+\. /.test(l));
    expect(lessons.map((l) => l.trim().slice(0, 6))).toEqual(['1. 001', '2. 002', '3. 003']);
    expect(lessons[0]).toContain(
      `sub_id=${ids['16 - Fire Slash/001 Intro to fire slash.mp4.srt']}`,
    );
    expect(lessons[0]).toContain('[FIRST — goal]');
    expect(lessons[1]).toContain(
      `sub_id=${ids['16 - Fire Slash/002 Building the mesh.en_US.vtt']}`,
    );
    expect(lessons[2]).toContain('no transcript');
    expect(lessons[2]).toContain('[LAST — result]');
    expect(text).toContain('COMPANION FILES (1):');
    expect(text).toContain('doc  Fire_Slash_Finished/Saved/AutoScreenshot.png');
    expect(text).toContain('Folder(s) shipped with this section: Fire_Slash_Finished');
  });

  it('hands out transcript ids that get_context can read', async () => {
    const id = ids['16 - Fire Slash/001 Intro to fire slash.mp4.srt'];
    const context = await server.call('get_context', { file_id: id, around_ms: 0, window_s: 600 });
    expect(context.content[0].text).toContain('Today we build a fire slash.');
  });

  it('asks which section is meant when several match, and narrows by course', async () => {
    const both = await arc({ section: 'intro' });
    expect(both).toContain('2 sections match');
    expect(both).toContain('[Niagara VFX] 17 - Intro 100%_done  (1 lessons)');
    expect(both).toContain('[Blender Basics] 01 - Intro  (1 lessons)');
    expect(await arc({ section: 'intro', course: 'blender' })).toContain(
      'Blender Basics — 01 - Intro',
    );
  });

  it('treats % and _ in a section name as plain characters', async () => {
    expect(await arc({ section: '100%_done' })).toContain('17 - Intro 100%_done');
    expect(await arc({ section: '%' })).toContain('17 - Intro 100%_done  (1 lessons');
    expect(await arc({ section: 'f_re' })).toBe('No section matched.');
  });

  it('finds a course whose lessons sit at its root, and lists a named course', async () => {
    expect(await arc({ section: 'flat course' })).toContain(
      'Flat Course — (course root)  (1 lessons',
    );
    const listed = await arc({ section: 'niagara vfx' });
    expect(listed).toContain('No section folder has that name, but a course does');
    expect(listed).toContain('16 - Fire Slash  (3 lessons)');
  });

  it('answers empty and unmatched input without failing', async () => {
    expect(await arc({ section: '  ' })).toBe('Empty section.');
    expect(await arc({ section: 'zzz no such section' })).toBe('No section matched.');
    // A lesson's own file name is not a section name.
    expect(await arc({ section: 'welcome' })).toBe('No section matched.');
  });

  it('picks the section itself when it also holds lessons in a subfolder', async () => {
    const text = await arc({ section: 'ice wall' });
    expect(text.split('\n')[0]).toBe('Niagara VFX — 18 - Ice Wall  (3 lessons, 0.1 h)');
    expect(text).toContain('video  Bonus/001 Extra.mp4');
    expect(await arc({ section: 'bonus' })).toContain('18 - Ice Wall/Bonus  (1 lessons');
  });

  it('pairs a subtitle with a lesson whose name ends like a language tag', async () => {
    const lessons = (await arc({ section: 'ice wall' }))
      .split('\n')
      .filter((l) => /^\s+\d+\. /.test(l));
    expect(lessons[0]).toContain('no transcript');
    expect(lessons[1]).toContain(`sub_id=${ids['18 - Ice Wall/002 Mesh v2.fx.srt']}`);
    expect(lessons[2]).toContain(`sub_id=${ids['18 - Ice Wall/003 Export.to.UE.srt']}`);
  });

  it('always shows the last lesson when the list is cut', async () => {
    const lessons = (await arc({ section: 'fire slash', limit: 2 })).split('\n');
    const numbered = lessons.filter((l) => /^\s+(\d+\. |\.\.\. )/.test(l)).map((l) => l.trim());
    expect(numbered).toHaveLength(3);
    expect(numbered[0]).toMatch(/^1\. 001 .*\[FIRST — goal\]$/);
    expect(numbered[1]).toBe('... 1 more');
    expect(numbered[2]).toMatch(/^3\. 003 .*\[LAST — result\]$/);
  });
});
