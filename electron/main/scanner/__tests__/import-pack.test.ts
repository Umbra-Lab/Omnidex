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
    const undone = run('--undo', done.json.receipt, '--editor-is-closed');
    expect(undone.err).toBe('');
    expect(undone.json).toMatchObject({ removed: 2, state: 'undone' });
    expect(undone.json.kept).toEqual([join(content, 'Readme.txt')]);
    expect(tree(content)).toEqual(['Readme.txt']);
    expect(run('--undo', done.json.receipt, '--editor-is-closed').json).toMatchObject({
      removed: 0,
      state: 'undone',
    });
  });

  it('pins the digest to the size and date of every source file', () => {
    const target = project('Pinned');
    const source = join(library, 'SwordPack', 'Readme.txt');
    const { digest } = planFor(target);
    // Same size, new date: a file replaced in the pack after the plan was read.
    utimesSync(source, new Date(), new Date());
    try {
      expect(planFor(target).digest).not.toBe(digest);
      expect(apply(target, digest, '--accept', 'ownership-not-recorded').code).toBe(2);
    } finally {
      utimesSync(source, old, old);
    }
    expect(planFor(target).digest).toBe(digest);
  });

  it('will not use a receipt path that is taken', () => {
    const target = project('Taken');
    const receiptPath = join(dir, 'taken', 'receipt.json');
    writeFile(`${receiptPath}.part`, 'someone else is writing this');
    const { digest } = planFor(target);
    const refused = apply(
      target,
      digest,
      '--accept',
      'ownership-not-recorded',
      '--receipt',
      receiptPath,
    );
    expect(refused.code).toBe(2);
    expect(readFileSync(`${receiptPath}.part`, 'utf8')).toBe('someone else is writing this');
    expect(tree(dirname(target))).toEqual(['Taken.uproject']);
  });

  /** A project folder and a receipt for copies into it, as a run would write them. */
  const staged = (name: string) => {
    const out = join(dir, name);
    const projectFile = join(out, 'Game.uproject');
    writeFile(projectFile, '{}');
    const receiptPath = join(out, 'receipt.json');
    const source = join(library, 'SwordPack', 'Readme.txt');
    const size = statSync(source).size;
    const copyTo = (...parts: string[]) => ({
      from: source,
      to: join(out, 'Content', ...parts),
      size,
      mtimeMs: old.getTime(),
    });
    const receipt = (state: Receipt['state'], files: unknown[], more: Json = {}): Receipt =>
      ({
        tool: 'omnidex-import-pack',
        state,
        started: new Date().toISOString(),
        plan: { project: { file: projectFile } },
        files,
        folders: [],
        ...more,
      }) as Receipt;
    const save = (value: Receipt, path = receiptPath) => {
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    return { out, projectFile, receiptPath, source, size, copyTo, receipt, save };
  };

  it('rolls a failed copy back to nothing', async () => {
    const s = staged('rollback');
    const gone = { ...s.copyTo('A', 'B', 'Two.txt'), from: join(library, 'gone.txt') };
    const failing = copyAll(
      [s.copyTo('A', 'One.txt'), gone],
      s.receiptPath,
      s.receipt('started', []),
      2 ** 40,
    );
    await expect(failing).rejects.toThrow('rolled back');
    expect(tree(s.out)).toEqual(['Game.uproject', 'receipt.json']);
    const after = JSON.parse(readFileSync(s.receiptPath, 'utf8'));
    expect(after).toMatchObject({ state: 'rolled-back', leftBehind: [] });
    expect(undo(s.receiptPath)).toMatchObject({ removed: 0, state: 'rolled-back' });
  });

  it('rolls back the files before a folder that cannot be made', async () => {
    // A plain file stands where the pack has a folder: the copy before it must go too.
    const s = staged('blocked-folder');
    writeFile(join(s.out, 'Content', 'Meshes'), 'a file, not a folder');
    const run2 = copyAll(
      [s.copyTo('Materials', 'One.txt'), s.copyTo('Meshes', 'Two.txt')],
      join(s.out, 'r.json'),
      s.receipt('started', []),
      2 ** 40,
    );
    await expect(run2).rejects.toThrow('rolled back');
    expect(tree(join(s.out, 'Content'))).toEqual(['Meshes']);
    expect(readFileSync(join(s.out, 'Content', 'Meshes'), 'utf8')).toBe('a file, not a folder');
  });

  it('never replaces or removes a file that appears at a destination', async () => {
    const s = staged('appeared');
    const theirs = s.copyTo('Theirs.txt');
    writeFile(theirs.to, 'someone else wrote this');
    const clash = copyAll(
      [s.copyTo('Mine.txt'), theirs],
      s.receiptPath,
      s.receipt('started', []),
      2 ** 40,
    );
    await expect(clash).rejects.toThrow('rolled back');
    expect(tree(join(s.out, 'Content'))).toEqual(['Theirs.txt']);
    expect(readFileSync(theirs.to, 'utf8')).toBe('someone else wrote this');
  });

  it('undoes a run that died: what it finished, and the one file it was writing', () => {
    const s = staged('died');
    const finished = s.copyTo('Finished.txt');
    const partial = s.copyTo('Partial.txt');
    const never = s.copyTo('NeverReached.txt');
    // The run finished file 0 and died inside file 1. File 2 was copied later by another
    // run, and is equal to the source like any import.
    for (const copy of [finished, never]) {
      writeFile(copy.to, readFileSync(s.source, 'utf8'));
      utimesSync(copy.to, old, old);
    }
    s.save(s.receipt('started', [finished, partial, never], { folders: [join(s.out, 'Content')] }));
    writeFileSync(`${s.receiptPath}.journal`, 'b 0\nd 0\nb 1\n');
    writeFile(partial.to, 'no');
    expect(undo(s.receiptPath)).toMatchObject({ removed: 2, kept: [], state: 'undone' });
    expect(tree(join(s.out, 'Content'))).toEqual(['NeverReached.txt']);
    expect(existsSync(`${s.receiptPath}.journal`)).toBe(false);
  });

  it('keeps an unfinished file that is older than the run or larger than its source', () => {
    const s = staged('not-partial');
    const olderFile = s.copyTo('Older.txt');
    writeFile(olderFile.to, 'x');
    utimesSync(olderFile.to, old, old);
    s.save(s.receipt('started', [olderFile]));
    writeFileSync(`${s.receiptPath}.journal`, 'b 0\n');
    expect(undo(s.receiptPath)).toMatchObject({ removed: 0, kept: [olderFile.to] });

    const second = join(s.out, 'second.json');
    const larger = s.copyTo('Larger.txt');
    s.save(s.receipt('started', [larger]), second);
    writeFileSync(`${second}.journal`, 'b 0\n');
    writeFile(larger.to, 'longer than the source file is');
    expect(undo(second)).toMatchObject({ removed: 0, kept: [larger.to] });
  });

  it('will not let a receipt point undo at files the run did not write', () => {
    const s = staged('forged');
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'not yours');
    const asset = s.copyTo('Asset.uasset');
    writeFile(asset.to, 'made in the editor, never imported');
    const exact = (to: string) => ({
      ...s.copyTo(),
      to,
      size: statSync(to).size,
      mtimeMs: statSync(to).mtimeMs,
    });
    let n = 0;
    const forge = (value: Receipt) => s.save(value, join(s.out, `forged-${n++}.json`));

    // Paths outside Content and Plugins, a source inside the project, and a project that
    // does not exist: each stops the undo whole.
    for (const forged of [
      forge(s.receipt('complete', [exact(asset.to), exact(victim)])),
      forge(s.receipt('complete', [exact(s.projectFile)])),
      forge(
        s.receipt('complete', [
          { ...exact(victim), to: join(s.out, 'Content', '..', '..', 'victim.txt') },
        ]),
      ),
      forge(s.receipt('complete', [exact(asset.to)], { folders: [dir] })),
      forge(s.receipt('complete', [{ ...exact(asset.to), from: asset.to }])),
      forge(s.receipt('complete', [{ to: asset.to }])),
      forge(s.receipt('complete', [null])),
      forge(
        s.receipt('complete', [exact(asset.to)], {
          plan: { project: { file: join(s.out, 'No.uproject') } },
        }),
      ),
    ]) {
      expect(() => undo(forged)).toThrow();
    }

    // Sizes, dates and states in the receipt count for nothing: the file is compared
    // with the source on disk, and a run that claims to have died needs its journal.
    const lying = { ...asset, size: 1e300, mtimeMs: 0 };
    const claims = s.receipt('started', [lying], { started: '1970-01-01T00:00:00.000Z' });
    expect(undo(forge(claims))).toMatchObject({ removed: 0 });
    expect(undo(forge(s.receipt('complete', [exact(asset.to)])))).toMatchObject({
      removed: 0,
      kept: [asset.to],
    });
    const journalled = forge(s.receipt('started', [lying]));
    writeFile(join(s.out, 'Content', 'Later.txt'), 'x');
    writeFileSync(`${journalled}.journal`, 'b 0\n');
    expect(undo(journalled)).toMatchObject({ removed: 0, kept: [asset.to] });

    // A folder under Content that is a link to somewhere else is not in the project.
    const outside = join(dir, 'outside');
    writeFile(join(outside, 'B.uasset'), 'b');
    symlinkSync(outside, join(s.out, 'Content', 'Linked'), 'junction');
    const linked = join(s.out, 'Content', 'Linked', 'B.uasset');
    expect(() => undo(forge(s.receipt('complete', [exact(linked)])))).toThrow('outside');

    expect(readFileSync(victim, 'utf8')).toBe('not yours');
    expect(readFileSync(asset.to, 'utf8')).toBe('made in the editor, never imported');
    expect(existsSync(join(outside, 'B.uasset'))).toBe(true);
  });

  it('checks for an open editor before undo removes anything', () => {
    const s = staged('editor-open');
    const copy = s.copyTo('One.txt');
    writeFile(copy.to, readFileSync(s.source, 'utf8'));
    utimesSync(copy.to, old, old);
    s.save(s.receipt('complete', [copy]));
    const seen: string[] = [];
    expect(() =>
      undo(s.receiptPath, (projectFile) => {
        seen.push(projectFile);
        throw new Error('editor is open');
      }),
    ).toThrow('editor is open');
    expect(seen).toEqual([s.projectFile]);
    expect(existsSync(copy.to)).toBe(true);
    expect(undo(s.receiptPath)).toMatchObject({ removed: 1 });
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

  it('refuses a link standing where a file would go, even one that points nowhere', (context) => {
    const target = project('Dangling');
    const planted = join(library, 'planted.txt');
    const spot = join(dirname(target), 'Content', 'SwordPack', 'Readme.txt');
    mkdirSync(dirname(spot), { recursive: true });
    try {
      symlinkSync(planted, spot, 'file');
    } catch {
      // File links need a privilege on some Windows machines; nothing to test without one.
      context.skip();
    }
    const { json } = run('--id', String(swords), '--project', target);
    expect(json.applicable).toBe(false);
    const refused = apply(
      target,
      json.digest,
      '--accept',
      'ownership-not-recorded,destination-exists',
    );
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('not a plain file');
    expect(existsSync(planted)).toBe(false);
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
    expect(editorBlocking(['UE "C:\\UE_4.27\\UE4Editor.exe"'], mine)).not.toBeNull();
    expect(
      editorBlocking(
        ['UE "C:\\UE\\UnrealEditor.exe" "D:\\Jeux\\Café\\Café.uproject"'],
        'D:\\Jeux\\Café\\Café.uproject',
      ),
    ).not.toBeNull();
  });
});
