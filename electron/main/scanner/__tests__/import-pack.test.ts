import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Database } from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyAll,
  editorBlocking,
  type Receipt,
  undo,
} from '../../../../scripts/import-pack/import-pack.mjs';
import { runMigrations } from '../../db/migrator';
import { type Json, writeFile, writePackage } from './oracle-fixtures';

// The import script end to end, on a throwaway library, database and projects.

const tree = (root: string) =>
  existsSync(root) ? readdirSync(root, { recursive: true }).map(String).sort() : [];

describe('import-pack', () => {
  let dir: string;
  let library: string;
  let dbPath: string;
  let swords: number;
  const old = new Date('2024-05-06T07:08:09Z');

  const project = (name: string, engine = '5.9') => {
    const file = join(dir, 'projects', name, `${name}.uproject`);
    writeFile(file, JSON.stringify({ EngineAssociation: engine }));
    return file;
  };

  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/import-pack/import-pack.mjs', ...args, '--json'],
      {
        env: { ...process.env, ORACLE_DB: dbPath, ORACLE_ENGINE_ROOT: join(dir, 'engines') },
        encoding: 'utf8',
      },
    );
    let json: Json = {};
    try {
      json = JSON.parse(result.stdout);
    } catch {
      // A refusal prints its reason on stderr and no JSON.
    }
    return { code: result.status, json, err: result.stderr };
  };
  const planFor = (target: string) => run('--id', String(swords), '--project', target).json;
  const apply = (target: string, digest: string, ...more: string[]) =>
    run(
      '--id',
      String(swords),
      '--project',
      target,
      '--apply',
      '--plan',
      digest,
      '--editor-is-closed',
      ...more,
    );

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'import-pack-'));
    library = join(dir, 'library');
    dbPath = join(dir, 'omnidex.db');
    const pack = join(library, 'SwordPack');
    writePackage(join(pack, 'Meshes', 'Sword.uasset'), '5.3', ['/Game/SwordPack/Meshes/Sword']);
    writePackage(join(pack, 'Materials', 'M_Steel.uasset'), '5.3', [
      '/Game/SwordPack/Materials/M_Steel',
    ]);
    writeFile(join(pack, 'Readme.txt'), 'notes');
    for (const file of tree(pack)) {
      const path = join(pack, file);
      if (statSync(path).isFile()) utimesSync(path, old, old);
    }
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=wal');
    runMigrations(db as unknown as Database, {
      migrationsDir: resolve('electron/main/db/migrations'),
    });
    db.prepare(
      "INSERT INTO scan_locations (id, name, path, created_date) VALUES (1, 'Organized', ?, '2026-01-01')",
    ).run(library);
    // A scan location on a drive that is not attached must not stop a plan.
    db.exec(
      "INSERT INTO scan_locations (id, name, path, created_date) VALUES (2, 'Unplugged', 'B:/Not Attached/Packs', '2026-01-01')",
    );
    swords = Number(
      db
        .prepare(
          "INSERT INTO assets (name, file_path, asset_type, file_size, created_date, modified_date, scan_location_id) VALUES ('SwordPack', ?, 'unreal_pack', 1, '2026-01-01', '2026-01-01', 1)",
        )
        .run(pack).lastInsertRowid,
    );
    db.close();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('prints the plan and its digest, and writes nothing', () => {
    const target = project('Look');
    const before = [tree(library), tree(dirname(target))];
    const { code, json } = run('--id', String(swords), '--project', target);
    expect(code).toBe(0);
    expect(json.applied).toBe(false);
    expect(json.applicable).toBe(true);
    expect(json.totals).toMatchObject({ files: 3, skipped: 0 });
    expect(json.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(json.plan.status).toBe('review');
    expect([tree(library), tree(dirname(target))]).toEqual(before);
  });

  it('applies only the plan that was read, with every warning accepted', () => {
    const target = project('Strict');
    const { digest } = planFor(target);
    const stale = apply(target, '0000000000000000', '--accept', 'ownership-not-recorded');
    expect(stale.code).toBe(2);
    expect(stale.err).toContain('not the one named by --plan');
    const unaccepted = apply(target, digest);
    expect(unaccepted.code).toBe(2);
    expect(unaccepted.err).toContain('ownership-not-recorded');
    const cramped = apply(
      target,
      digest,
      '--accept',
      'ownership-not-recorded',
      '--reserve-gb',
      '100000000',
    );
    expect(cramped.code).toBe(2);
    expect(cramped.err).toContain('Not enough room');
    expect(tree(dirname(target))).toEqual(['Strict.uproject']);
  });

  it('never applies a blocked plan', () => {
    const target = project('Older', '5.2');
    const { digest, plan } = planFor(target);
    expect(plan.status).toBe('blocked');
    const refused = apply(target, digest, '--accept', 'ownership-not-recorded');
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('blocked');
    expect(tree(dirname(target))).toEqual(['Older.uproject']);
  });

  it('copies the pack, keeps file dates, leaves the library alone and can undo it', () => {
    const target = project('Real');
    const libraryBefore = tree(library);
    const { digest } = planFor(target);
    const done = apply(target, digest, '--accept', 'ownership-not-recorded');
    expect(done.err).toBe('');
    expect(done.json).toMatchObject({ applied: true, copied: 3, skipped: 0 });

    const content = join(dirname(target), 'Content', 'SwordPack');
    expect(tree(content)).toEqual(tree(join(library, 'SwordPack')));
    const copied = statSync(join(content, 'Meshes', 'Sword.uasset'));
    expect(copied.size).toBe(statSync(join(library, 'SwordPack', 'Meshes', 'Sword.uasset')).size);
    expect(Math.abs(copied.mtimeMs - old.getTime())).toBeLessThan(2000);
    expect(tree(library)).toEqual(libraryBefore);
    const receipt = JSON.parse(readFileSync(done.json.receipt, 'utf8'));
    expect(receipt).toMatchObject({ tool: 'omnidex-import-pack', state: 'complete', digest });
    expect(receipt.files).toHaveLength(3);

    // A second run finds the same files already there and copies none of them.
    const again = planFor(target);
    expect(again.digest).not.toBe(digest);
    const second = apply(
      target,
      again.digest,
      '--accept',
      'ownership-not-recorded,already-present',
    );
    expect(second.json).toMatchObject({ applied: true, copied: 0, skipped: 3 });

    // Undo removes what the first run wrote, but not a file changed since.
    appendFileSync(join(content, 'Readme.txt'), ' edited in the project');
    const undone = run('--undo', done.json.receipt);
    expect(undone.err).toBe('');
    expect(undone.json).toMatchObject({ removed: 2, state: 'undone' });
    expect(undone.json.kept).toEqual([join(content, 'Readme.txt')]);
    expect(tree(content)).toEqual(['Readme.txt']);
    expect(run('--undo', done.json.receipt).json).toMatchObject({ removed: 0, state: 'undone' });
  });

  it('rolls a failed copy back to nothing', async () => {
    const out = join(dir, 'rollback');
    const source = join(library, 'SwordPack', 'Readme.txt');
    const size = statSync(source).size;
    const receiptPath = join(out, 'receipt.json');
    const receipt: Receipt = {
      tool: 'omnidex-import-pack',
      state: 'started',
      started: new Date().toISOString(),
      files: [],
      folders: [],
    };
    const copies = [
      { from: source, to: join(out, 'Content', 'A', 'One.txt'), size, mtimeMs: old.getTime() },
      {
        from: join(library, 'gone.txt'),
        to: join(out, 'Content', 'A', 'B', 'Two.txt'),
        size,
        mtimeMs: 0,
      },
    ];
    await expect(copyAll(copies, receiptPath, receipt, 2 ** 40)).rejects.toThrow('rolled back');
    expect(tree(out)).toEqual(['receipt.json']);
    expect(JSON.parse(readFileSync(receiptPath, 'utf8')).state).toBe('rolled-back');

    // A file that appears at a destination after the check is not replaced or removed.
    const theirs = join(out, 'Content', 'Theirs.txt');
    mkdirSync(dirname(theirs), { recursive: true });
    writeFileSync(theirs, 'someone else wrote this');
    const clash = [{ from: source, to: theirs, size, mtimeMs: old.getTime() }];
    const second = { ...receipt, state: 'started' as const };
    await expect(copyAll(clash, join(out, 'receipt2.json'), second, 2 ** 40)).rejects.toThrow();
    expect(readFileSync(theirs, 'utf8')).toBe('someone else wrote this');
  });

  it('undoes a run that died, removing partial files but not larger or older ones', () => {
    const out = join(dir, 'died');
    const partial = join(out, 'Content', 'Partial.uasset');
    const grown = join(out, 'Content', 'Grown.uasset');
    const earlier = join(out, 'Content', 'Earlier.uasset');
    mkdirSync(dirname(partial), { recursive: true });
    writeFileSync(partial, 'half');
    writeFileSync(grown, 'longer than the source was');
    writeFileSync(earlier, 'x');
    utimesSync(earlier, old, old);
    const receiptPath = join(out, 'receipt.json');
    writeFile(join(out, 'Died.uproject'), '{}');
    const entry = (to: string) => ({ from: 'unused', to, size: 8, mtimeMs: old.getTime() });
    const receipt = (files: unknown[], folders: string[]) =>
      JSON.stringify({
        tool: 'omnidex-import-pack',
        state: 'started',
        started: new Date(Date.now() - 60_000).toISOString(),
        plan: { project: { file: join(out, 'Died.uproject') } },
        files,
        folders,
      });
    writeFileSync(
      receiptPath,
      receipt([entry(partial), entry(grown), entry(earlier)], [dirname(partial)]),
    );
    expect(undo(receiptPath)).toMatchObject({ removed: 1, kept: [grown, earlier] });
    expect(existsSync(partial)).toBe(false);
    expect(() => undo(join(out, 'Content', 'Grown.uasset'))).toThrow('receipt');
  });

  it('will not let a receipt point undo at files outside the project', () => {
    const out = join(dir, 'forged');
    writeFile(join(out, 'Game.uproject'), '{}');
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'not yours');
    const inside = join(out, 'Content', 'A.uasset');
    writeFile(inside, 'a');
    const exact = (to: string) => {
      const now = statSync(to);
      return { from: 'unused', to, size: now.size, mtimeMs: now.mtimeMs };
    };
    const forge = (
      files: unknown[],
      folders: string[] = [],
      projectFile = join(out, 'Game.uproject'),
    ) => {
      const path = join(out, `receipt-${Math.random().toString(16).slice(2)}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          tool: 'omnidex-import-pack',
          state: 'complete',
          started: new Date().toISOString(),
          plan: { project: { file: projectFile } },
          files,
          folders,
        }),
      );
      return path;
    };
    // A file elsewhere, the project file itself, a climb out of Content, a folder
    // elsewhere, and a project that does not exist: each stops the undo whole.
    for (const receipt of [
      forge([exact(inside), exact(victim)]),
      forge([exact(join(out, 'Game.uproject'))]),
      forge([{ ...exact(victim), to: join(out, 'Content', '..', '..', 'victim.txt') }]),
      forge([exact(inside)], [dir]),
      forge([exact(inside)], [], join(out, 'Missing.uproject')),
      forge([{ to: inside }]),
    ]) {
      expect(() => undo(receipt)).toThrow();
    }
    // A folder under Content that is a link to somewhere else is not in the project.
    const outside = join(dir, 'outside');
    writeFile(join(outside, 'B.uasset'), 'b');
    symlinkSync(outside, join(out, 'Content', 'Linked'), 'junction');
    const linked = join(out, 'Content', 'Linked', 'B.uasset');
    expect(() => undo(forge([exact(linked)]))).toThrow('outside');
    expect(readFileSync(victim, 'utf8')).toBe('not yours');
    expect(existsSync(inside)).toBe(true);
    expect(existsSync(join(outside, 'B.uasset'))).toBe(true);
  });

  it('refuses to copy through a folder that links out of the project', () => {
    const target = project('Linked');
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(dirname(target), 'Content'), { recursive: true });
    symlinkSync(elsewhere, join(dirname(target), 'Content', 'SwordPack'), 'junction');
    const { json } = run('--id', String(swords), '--project', target);
    expect(json.applicable).toBe(false);
    const refused = apply(
      target,
      json.digest,
      '--accept',
      'ownership-not-recorded,destination-exists',
    );
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('not inside the project');
    expect(tree(elsewhere)).toEqual([]);
  });

  it('treats an editor with this project, or with no project named, as open', () => {
    const mine = 'D:\\Games\\Real\\Real.uproject';
    const other = 'UE "C:\\UE_5.9\\UnrealEditor.exe" "D:\\Games\\Other\\Other.uproject" -log';
    expect(editorBlocking([other], mine)).toBeNull();
    expect(editorBlocking([], mine)).toBeNull();
    expect(
      editorBlocking(
        [other, 'UE "C:\\UE_5.9\\UnrealEditor.exe" "d:\\games\\real\\REAL.uproject"'],
        mine,
      ),
    ).toContain('REAL');
    expect(editorBlocking(['UE'], mine)).toBe('UE');
    expect(editorBlocking(['UE "C:\\UE_5.9\\UnrealEditor.exe"'], mine)).not.toBeNull();
  });
});
