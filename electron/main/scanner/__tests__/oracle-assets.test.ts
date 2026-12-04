import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Database } from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../db/migrator';

// The Oracle MCP server's asset tools and protocol, driven over stdio against the real
// migrated schema, with throwaway packs and projects on disk.

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC replies are read field by field.
type Json = Record<string, any>;

/** A `.uasset` with the two things the Oracle reads: saved engine and name strings. */
function writePackage(file: string, engine: string, names: string[]) {
  const [major, minor] = engine.split('.').map(Number);
  const fstring = (value: string) => {
    const wide = [...value].some((c) => c.charCodeAt(0) > 127);
    const body = Buffer.from(`${value}\0`, wide ? 'utf16le' : 'latin1');
    const length = Buffer.alloc(4);
    length.writeInt32LE(wide ? -(value.length + 1) : value.length + 1);
    return Buffer.concat([length, body]);
  };
  const head = Buffer.alloc(40);
  head.writeUInt32LE(0x9e2a83c1, 0);
  head.writeInt32LE(-8, 4);
  const version = Buffer.alloc(10);
  version.writeUInt16LE(major, 0);
  version.writeUInt16LE(minor, 2);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    Buffer.concat([
      head,
      version,
      fstring(`++UE${major}+Release-${engine}`),
      ...names.map((n) => Buffer.concat([fstring(n), Buffer.alloc(4)])),
    ]),
  );
}

function writeFile(file: string, content = 'x') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function tree(root: string): string[] {
  return readdirSync(root, { recursive: true }).map(String).sort();
}

/** Enough of JSON Schema to hold the server to the output schemas it declares. */
function violations(schema: Json, value: unknown, at = '$'): string[] {
  if (schema.anyOf) {
    return schema.anyOf.some((s: Json) => violations(s, value, at).length === 0)
      ? []
      : [`${at}: matches no alternative`];
  }
  if (schema.enum) return schema.enum.includes(value) ? [] : [`${at}: ${value} not in enum`];
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const allowed = [schema.type].flat();
  if (!allowed.includes(kind)) return [`${at}: ${kind}, expected ${allowed.join('|')}`];
  if (kind === 'array') {
    return (value as unknown[]).flatMap((v, i) => violations(schema.items, v, `${at}[${i}]`));
  }
  if (kind !== 'object') return [];
  const record = value as Json;
  return [
    ...(schema.required ?? [])
      .filter((key: string) => !(key in record))
      .map((key: string) => `${at}.${key}: missing`),
    ...Object.entries(schema.properties ?? {}).flatMap(([key, s]) =>
      key in record ? violations(s as Json, record[key], `${at}.${key}`) : [],
    ),
  ];
}

function startServer(env: Record<string, string>) {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['scripts/oracle-mcp/server.mjs'],
    { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const waiting = new Map<number, (message: Json) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let next = 1;
  const rpc = (method: string, params?: Json) =>
    new Promise<Json>((resolveReply, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolveReply(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name: string, args: Json) =>
    (await rpc('tools/call', { name, arguments: args })).result as Json;
  const stop = async () => {
    const exited = new Promise((done) => child.once('exit', done));
    child.kill();
    await exited;
  };
  return { rpc, call, stop };
}

describe('Oracle asset tools', () => {
  let dir: string;
  let library: string;
  let dbPath: string;
  let engines: string;
  let server: ReturnType<typeof startServer>;
  let schemas: Map<string, Json>;
  const ids: Record<string, number> = {};

  const project = (name: string, engine: string) => {
    const file = join(dir, 'projects', name, `${name}.uproject`);
    writeFile(file, `﻿${JSON.stringify({ EngineAssociation: engine })}`);
    return file;
  };

  /** Call a tool that must succeed and return its structured result, schema-checked. */
  async function structured(name: string, args: Json): Promise<Json> {
    const result = await server.call(name, args);
    expect(result.isError, result.content?.[0]?.text).toBeUndefined();
    expect(violations(schemas.get(name) as Json, result.structuredContent)).toEqual([]);
    return result.structuredContent;
  }
  const codes = (plan: Json) => plan.conflicts.map((c: Json) => c.code);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'oracle-assets-'));
    library = join(dir, 'library');
    engines = join(dir, 'engines');
    dbPath = join(dir, 'omnidex.db');
    writeFile(
      join(engines, 'UE_5.9', 'Engine', 'Plugins', 'FX', 'Niagara', 'Niagara.uplugin'),
      '{}',
    );
    writeFile(join(engines, 'UE_5.9', 'Engine', 'Binaries', 'Win64', 'UnrealEditor-Cmd.exe'));

    // A well-formed pack with one outside reference and one engine plugin reference.
    const swords = join(library, 'Swords (5.3)', 'SwordPack');
    writePackage(join(swords, 'Meshes', 'Sword.uasset'), '5.3', [
      '/Game/SwordPack/Meshes/Sword',
      '/Game/SwordPack/Materials/M_Steel.M_Steel',
      '/Game/Mannequin/Mesh/Skeleton',
      '/Niagara/Modules/Spawn',
      '/MissingFx/Thing',
      '/Script/Engine',
    ]);
    writePackage(join(swords, 'Materials', 'M_Steel.uasset'), '5.1', [
      '/Game/SwordPack/Materials/M_Steel',
    ]);
    // Only a subfolder is indexed; its files name the whole pack's root.
    const cover = join(library, 'CoverPack');
    writePackage(join(cover, 'Animations', 'InPlace', 'Hide.uasset'), '4.26', [
      '/Game/CoverPack/Animations/InPlace/Hide',
      '/Game/CoverPack/Mannequin/Skel',
    ]);
    writePackage(join(cover, 'Mannequin', 'Skel.uasset'), '4.26', [
      '/Game/CoverPack/Mannequin/Skel',
    ]);
    // The folder was renamed after it left /Game.
    const renamed = join(library, 'rocks-final-v2');
    writePackage(join(renamed, 'Meshes', 'Rock.uasset'), '5.4', ['/Game/RockKit/Meshes/Rock']);
    writePackage(join(renamed, 'Maps', 'Démo.umap'), '5.4', ['/Game/RockKit/Maps/Démo']);
    // The skeleton sits beside the indexed folder, in the same Content folder.
    const hero = join(library, 'HeroBundle', 'Content', 'Hero');
    writePackage(join(hero, 'Run.uasset'), '5.2', ['/Game/Hero/Run', '/Game/HeroShared/Skel']);
    writePackage(join(library, 'HeroBundle', 'Content', 'HeroShared', 'Skel.uasset'), '5.4', [
      '/Game/HeroShared/Skel',
    ]);
    // A whole project, a code plugin and two engine variants in one folder.
    const sample = join(library, 'CombatSample');
    writeFile(join(sample, 'CombatSample.uproject'), JSON.stringify({ EngineAssociation: '5.4' }));
    writePackage(join(sample, 'Content', 'Combat', 'BP_Hit.uasset'), '5.4', [
      '/Game/Combat/BP_Hit',
    ]);
    const flock = join(library, 'Flock');
    writeFile(join(flock, 'Flock.uplugin'), JSON.stringify({ EngineVersion: '5.4.0' }));
    writeFile(join(flock, 'Source', 'Flock.cpp'));
    writePackage(join(flock, 'Content', 'BP_Flock.uasset'), '5.4', ['/Flock/BP_Flock']);
    const multi = join(library, 'Multi');
    writePackage(join(multi, '4.27', 'Content', 'Kit', 'A.uasset'), '4.27', ['/Game/Kit/A']);
    writePackage(join(multi, '5.3', 'Content', 'Kit', 'A.uasset'), '5.3', ['/Game/Kit/A']);
    // Unreal writes `Shot_1` as `Shot` plus a number, in the file's own name too.
    const shots = join(library, 'Shots');
    for (const n of [1, 2]) {
      writePackage(join(shots, 'Seq', `Shot_${n}.uasset`), '5.3', ['/Game/Shots/Seq/Shot']);
    }
    writePackage(join(shots, 'Seq', 'Master.uasset'), '5.3', [
      '/Game/Shots/Seq/Master',
      '/Game/Shots/Seq/Shot',
      '/Game/Shared/Rig',
      '/Game/Shots/Seq/Gone',
    ]);
    // A folder renamed in Explorer: some files still name the old folder.
    const twins = join(library, 'Twins', 'NewName');
    for (const name of ['A', 'B', 'C']) {
      writePackage(join(twins, `${name}.uasset`), '5.3', [`/Game/NewName/${name}`]);
    }
    for (const name of ['D', 'E']) {
      writePackage(join(twins, `${name}.uasset`), '5.3', [`/Game/OldName/${name}`]);
    }
    // A demo folder moved inside the pack, whose files still name its old place.
    const nested = join(library, 'Nested', 'Kit2');
    for (const name of ['A', 'B', 'C']) {
      writePackage(join(nested, `${name}.uasset`), '5.3', [`/Game/Kit2/${name}`, '/Game/Demo/Map']);
    }
    writePackage(join(nested, 'Demo', 'Map.uasset'), '5.3', ['/Game/Demo/Map']);
    // A category folder named like a folder inside the pack, with other packs beside it.
    const heroA = join(library, 'Characters', 'HeroA');
    writePackage(join(heroA, 'Mesh.uasset'), '5.3', ['/Game/Characters/HeroA/Mesh']);
    for (const name of ['A', 'B', 'C']) {
      writePackage(join(library, 'Characters', 'OtherPack', `${name}.uasset`), '5.3', [
        `/Game/OtherPack/${name}`,
      ]);
    }
    // One real package, one unfetched LFS pointer, and a content folder called Saved.
    const partial = join(library, 'Partial');
    writePackage(join(partial, 'Mesh.uasset'), '5.3', ['/Game/Partial/Mesh']);
    writeFile(join(partial, 'Pointer.uasset'), 'version https://git-lfs.github.com/spec/v1\n');
    writePackage(join(partial, 'Saved', 'BP.uasset'), '5.3', ['/Game/Partial/Saved/BP']);
    // A name that tries to climb out of Content.
    const climber = join(library, 'Climber');
    writePackage(join(climber, 'Meshes', 'Rock.uasset'), '5.3', ['/Game/../Meshes/Rock']);
    const inbox = join(dir, 'From Telegram', 'InboxPack');
    writePackage(join(inbox, 'InboxPack', 'A.uasset'), '5.3', ['/Game/InboxPack/A']);

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=wal');
    runMigrations(db as unknown as Database, {
      migrationsDir: resolve('electron/main/db/migrations'),
    });
    const location = db.prepare(
      "INSERT INTO scan_locations (id, name, path, created_date) VALUES (?, ?, ?, '2026-01-01')",
    );
    location.run(1, 'Organized', library);
    location.run(2, 'Telegram Inbox', join(dir, 'From Telegram'));
    const add = (key: string, path: string, extra: Json = {}) => {
      const row: Json = {
        name: key,
        file_path: path,
        asset_type: 'unreal_pack',
        file_size: 1000,
        created_date: '2026-01-01',
        modified_date: '2026-01-01',
        scan_location_id: 1,
        scan_search_text: `fixture ${key}`,
        ...extra,
      };
      const columns = Object.keys(row);
      const info = db
        .prepare(
          `INSERT INTO assets (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        )
        .run(...columns.map((c) => row[c]));
      ids[key] = Number(info.lastInsertRowid);
    };
    add('swords', swords, {
      orbital_title: 'Sword Pack',
      orbital_match_type: 'exact',
      orbital_match_confidence: 0.99,
      orbital_supported_versions: '["UE 5.01–5.07"]',
      orbital_last_checked_timestamp: '2026-04-25T00:00:00Z',
      orbital_fab_id: 'abc-123',
    });
    add('cover', join(cover, 'Animations', 'InPlace'), {
      orbital_title: 'Brutalist Structures',
      orbital_match_type: 'exact',
      orbital_match_confidence: 0.97,
      orbital_supported_versions: '["UE 5.00–5.07"]',
    });
    add('renamed', renamed);
    add('hero', hero);
    add('sample', sample);
    add('flock', flock);
    add('multi', multi);
    add('shots', shots);
    add('twins', twins);
    add('heroA', heroA);
    add('partial', partial);
    add('climber', climber);
    add('nested', nested);
    add('inbox', inbox, { scan_location_id: 2 });
    add('gone', join(library, 'NotThere'));
    add('lesson', join(library, 'Course'), { content_format: 'course', asset_type: 'folder' });
    db.exec("INSERT INTO assets_fts(assets_fts) VALUES('rebuild')");
    db.prepare(
      "INSERT INTO fab_library_items (listing_uid, title, synced_at) VALUES ('abc-123', 'Sword Pack', '2026-01-01')",
    ).run();
    db.close();

    server = startServer({ ORACLE_DB: dbPath, ORACLE_ENGINE_ROOT: engines });
    const list = await server.rpc('tools/list', {});
    schemas = new Map(list.result.tools.map((t: Json) => [t.name, t.outputSchema]));
  });

  afterAll(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('search_assets', () => {
    it('returns ids the other tools take, and leaves excluded locations out', async () => {
      const out = await structured('search_assets', { query: 'fixture', limit: 50 });
      const found = out.results.map((r: Json) => r.id);
      expect(found).toContain(ids.swords);
      expect(found).not.toContain(ids.inbox);
      expect(out.excluded).toBe(1);
    });

    it('does not repeat words from excluded assets when all matches were left out', async () => {
      const result = await server.call('search_assets', { query: 'inbxo' });
      expect(result.content[0].text.toLowerCase()).not.toContain('inbox');
      expect(result.structuredContent).toMatchObject({ results: [], excluded: 1 });
    });

    it('filters by type', async () => {
      const out = await structured('search_assets', { query: 'fixture', type: 'dcc_scene' });
      expect(out.results).toEqual([]);
    });
  });

  describe('get_pack', () => {
    it('reports the content path, engine versions, ownership and a possible update', async () => {
      const pack = await structured('get_pack', { id: ids.swords });
      expect(pack.kind).toBe('content');
      expect(pack.contentRoots).toEqual([
        {
          gamePath: '/Game/SwordPack',
          source: join(library, 'Swords (5.3)', 'SwordPack'),
          savedWith: '5.3',
          partOf: null,
        },
      ]);
      expect(pack.engine).toMatchObject({
        oldestSaved: '5.1',
        newestSaved: '5.3',
        packageFiles: 2,
      });
      expect(pack.fab).toEqual({ listingId: 'abc-123', inAccount: true });
      expect(pack.listing.reliable).toBe(true);
      expect(pack.update.status).toBe('possible');
      expect(pack.warnings).toEqual([]);
    });

    it('distrusts a listing whose title is nowhere in the folder path', async () => {
      const pack = await structured('get_pack', { id: ids.cover });
      expect(pack.listing.reliable).toBe(false);
      expect(pack.update.status).toBe('unknown');
      expect(pack.fab.inAccount).toBeNull();
      expect(pack.warnings.join(' ')).toContain('may be wrong');
      expect(pack.contentRoots[0]).toMatchObject({
        gamePath: '/Game/CoverPack/Animations/InPlace',
        source: join(library, 'CoverPack', 'Animations', 'InPlace'),
        partOf: join(library, 'CoverPack'),
      });
    });

    it('names a project, a plugin and a folder that is gone', async () => {
      expect(await structured('get_pack', { id: ids.sample })).toMatchObject({
        kind: 'project',
        engine: { declared: '5.4', newestSaved: '5.4' },
        contentRoots: [{ gamePath: '/Game/Combat' }],
      });
      expect(await structured('get_pack', { id: ids.flock })).toMatchObject({
        kind: 'plugin',
        engine: { declared: '5.4.0' },
      });
      expect(await structured('get_pack', { id: ids.gone })).toMatchObject({ kind: 'missing' });
    });

    it('refuses unknown ids, courses and excluded assets as tool errors', async () => {
      for (const [id, message] of [
        [999_999, 'No asset has id'],
        [ids.lesson, 'is a course'],
        [ids.inbox, 'ORACLE_EXCLUDE'],
        ['abc', 'must be a number'],
      ]) {
        const result = await server.call('get_pack', { id });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(message);
      }
    });
  });

  describe('plan_import', () => {
    it('copies a content root to its /Game path and writes nothing itself', async () => {
      const target = project('Game', '5.9');
      const before = [tree(library), tree(dirname(target))];
      const plan = await structured('plan_import', { id: ids.swords, project: dirname(target) });
      expect([tree(library), tree(dirname(target))]).toEqual(before);
      expect(plan.status).toBe('review');
      expect(plan.operations).toEqual([
        {
          from: join(library, 'Swords (5.3)', 'SwordPack'),
          to: join(dirname(target), 'Content', 'SwordPack'),
          files: 2,
        },
      ]);
      expect(plan.missing).toEqual([
        { gamePath: '/Game/Mannequin', packages: 1, examples: ['/Game/Mannequin/Mesh/Skeleton'] },
      ]);
      const plugins = plan.conflicts.filter((c: Json) => c.code === 'plugin-needed');
      expect(plugins).toHaveLength(1);
      expect(plugins[0].message).toContain('/MissingFx');
      expect(codes(plan)).not.toContain('ownership-not-recorded');
      expect(plan.steps.join('\n')).toContain('-run=ResavePackages');
      expect(plan.checked).toEqual({ packageFiles: 2, headersRead: 2, complete: true });
    });

    it('counts references the project already satisfies', async () => {
      const target = project('HasMannequin', '5.9');
      writeFile(join(dirname(target), 'Content', 'Mannequin', 'Mesh', 'Skeleton.uasset'));
      const plan = await structured('plan_import', { id: ids.swords, project: target });
      expect(plan.missing).toEqual([]);
      expect(plan.alreadyInProject).toBe(1);
    });

    it('keeps to the indexed folder when it is part of a larger pack', async () => {
      const target = project('CoverPart', '5.9');
      const plan = await structured('plan_import', { id: ids.cover, project: target });
      expect(plan.operations).toEqual([
        {
          from: join(library, 'CoverPack', 'Animations', 'InPlace'),
          to: join(dirname(target), 'Content', 'CoverPack', 'Animations', 'InPlace'),
          files: 1,
        },
      ]);
      const note = plan.conflicts.find((c: Json) => c.code === 'part-of-larger-pack');
      expect(note.message).toContain('1 missing reference(s) point into it');
      expect(plan.missing).toEqual([
        { gamePath: '/Game/CoverPack', packages: 1, examples: ['/Game/CoverPack/Mannequin/Skel'] },
      ]);
      const wrong = await server.call('plan_import', {
        id: ids.cover,
        project: target,
        scope: 'x',
      });
      expect(wrong.isError).toBe(true);
    });

    it('takes the whole pack when asked, and reads the rest of it', async () => {
      const target = project('Cover', '5.9');
      const plan = await structured('plan_import', {
        id: ids.cover,
        project: target,
        scope: 'pack',
      });
      expect(plan.checked).toEqual({ packageFiles: 2, headersRead: 2, complete: true });
      expect(plan.operations).toEqual([
        {
          from: join(library, 'CoverPack'),
          to: join(dirname(target), 'Content', 'CoverPack'),
          files: 2,
        },
      ]);
      expect(codes(plan)).toContain('content-outside-indexed-folder');
      expect(plan.missing).toEqual([]);
    });

    it('restores the name a renamed folder lost, non-ASCII file names included', async () => {
      const target = project('Rocks', '5.9');
      const plan = await structured('plan_import', { id: ids.renamed, project: target });
      expect(plan.operations).toEqual([
        {
          from: join(library, 'rocks-final-v2'),
          to: join(dirname(target), 'Content', 'RockKit'),
          files: 2,
        },
      ]);
    });

    it('finds numbered packages under the name Unreal stores for them', async () => {
      const target = project('Numbered', '5.9');
      writeFile(join(dirname(target), 'Content', 'Shared', 'Rig_3.uasset'));
      const plan = await structured('plan_import', { id: ids.shots, project: target });
      expect(plan.operations).toEqual([
        { from: join(library, 'Shots'), to: join(dirname(target), 'Content', 'Shots'), files: 3 },
      ]);
      expect(plan.alreadyInProject).toBe(1);
      expect(plan.missing).toEqual([
        { gamePath: '/Game/Shots', packages: 1, examples: ['/Game/Shots/Seq/Gone'] },
      ]);
    });

    it('copies one folder to one place when its files disagree about the name', async () => {
      const target = project('Twins', '5.9');
      const plan = await structured('plan_import', { id: ids.twins, project: target });
      expect(plan.operations).toEqual([
        {
          from: join(library, 'Twins', 'NewName'),
          to: join(dirname(target), 'Content', 'NewName'),
          files: 5,
        },
      ]);
      expect(codes(plan)).toContain('odd-paths');
    });

    it('says so when a nested folder is copied to a second place', async () => {
      const target = project('Nested', '5.9');
      const plan = await structured('plan_import', { id: ids.nested, project: target });
      expect(plan.operations.map((o: Json) => [o.to, o.files])).toEqual([
        [join(dirname(target), 'Content', 'Kit2'), 4],
        [join(dirname(target), 'Content', 'Demo'), 1],
      ]);
      expect(codes(plan)).toContain('copied-twice');
      expect(plan.missing).toEqual([]);
    });

    it('does not widen to a category folder that holds other packs', async () => {
      const target = project('Category', '5.9');
      const plan = await structured('plan_import', {
        id: ids.heroA,
        project: target,
        scope: 'pack',
      });
      expect(plan.operations).toEqual([
        {
          from: join(library, 'Characters', 'HeroA'),
          to: join(dirname(target), 'Content', 'Characters', 'HeroA'),
          files: 1,
        },
      ]);
      expect(codes(plan)).toContain('narrowed-to-indexed-folder');
      expect(codes(plan)).not.toContain('content-outside-indexed-folder');
      const pack = await structured('get_pack', { id: ids.heroA });
      expect(pack.contentRoots[0]).toMatchObject({
        gamePath: '/Game/Characters/HeroA',
        source: join(library, 'Characters', 'HeroA'),
      });
    });

    it('reports files it could not read and counts a content folder called Saved', async () => {
      const target = project('Partial', '5.9');
      writeFile(join(dirname(target), 'Content', 'Partial', 'Saved', 'BP.uasset'), 'mine');
      const plan = await structured('plan_import', { id: ids.partial, project: target });
      expect(plan.operations[0].files).toBe(3);
      expect(plan.checked).toEqual({ packageFiles: 3, headersRead: 2, complete: false });
      const unread = plan.conflicts.find((c: Json) => c.code === 'unreadable-packages');
      expect(unread.message).toContain('Pointer.uasset');
      expect(codes(plan)).toContain('would-overwrite');
      const pack = await structured('get_pack', { id: ids.partial });
      expect(pack.warnings.join(' ')).toContain('could not be read');
    });

    it('never plans a destination from a name with dot segments', async () => {
      const plan = await structured('plan_import', {
        id: ids.climber,
        project: project('Climb', '5.9'),
      });
      expect(plan.operations).toEqual([]);
      expect(codes(plan)).toContain('unknown-content-path');
      expect(plan.status).toBe('blocked');
    });

    it('refuses a pack that is already inside the target project', async () => {
      const target = project('Holder', '5.9');
      const inside = join(dirname(target), 'Content', 'Stuff');
      writePackage(join(inside, 'A.uasset'), '5.3', ['/Game/Stuff/A']);
      const db = new DatabaseSync(dbPath);
      const info = db
        .prepare(
          "INSERT INTO assets (name, file_path, asset_type, file_size, created_date, modified_date, scan_location_id) VALUES ('stuff', ?, 'unreal_pack', 1, '2026-01-01', '2026-01-01', 1)",
        )
        .run(inside);
      db.close();
      const plan = await structured('plan_import', {
        id: Number(info.lastInsertRowid),
        project: target,
      });
      expect(codes(plan)).toContain('pack-inside-project');
      expect(plan.status).toBe('blocked');
    });

    it('refuses a target project that sits inside the library', async () => {
      const inside = join(library, 'CombatSample', 'CombatSample.uproject');
      const plan = await structured('plan_import', { id: ids.swords, project: inside });
      expect(codes(plan)).toContain('project-in-library');
      expect(plan.status).toBe('blocked');
      expect(plan.steps).toEqual([]);
    });

    it('brings a referenced sibling folder along and checks its engine too', async () => {
      const target = project('Older', '5.3');
      const plan = await structured('plan_import', { id: ids.hero, project: target });
      expect(plan.operations.map((o: Json) => o.to)).toEqual([
        join(dirname(target), 'Content', 'Hero'),
        join(dirname(target), 'Content', 'HeroShared'),
      ]);
      expect(plan.missing).toEqual([]);
      expect(plan.status).toBe('blocked');
      expect(codes(plan)).toContain('engine-too-new');
    });

    it('blocks a pack saved by a newer engine and gives no steps', async () => {
      const plan = await structured('plan_import', {
        id: ids.swords,
        project: project('Old', '5.2'),
      });
      expect(plan.status).toBe('blocked');
      expect(codes(plan)).toContain('engine-too-new');
      expect(plan.steps).toEqual([]);
    });

    it('blocks an overwrite of a different file and only warns on an identical one', async () => {
      const different = project('Taken', '5.9');
      writeFile(join(dirname(different), 'Content', 'SwordPack', 'Meshes', 'Sword.uasset'), 'mine');
      const blocked = await structured('plan_import', { id: ids.swords, project: different });
      expect(codes(blocked)).toContain('would-overwrite');
      expect(blocked.status).toBe('blocked');

      // A copy tool keeps the file's date; an edit in the project does not.
      const source = join(library, 'Swords (5.3)', 'SwordPack', 'Meshes', 'Sword.uasset');
      const same = project('Same', '5.9');
      const copy = join(dirname(same), 'Content', 'SwordPack', 'Meshes', 'Sword.uasset');
      mkdirSync(dirname(copy), { recursive: true });
      copyFileSync(source, copy);
      utimesSync(copy, new Date(0), new Date(0));
      const edited = await structured('plan_import', { id: ids.swords, project: same });
      expect(codes(edited)).toContain('would-overwrite');
      utimesSync(copy, statSync(source).atime, statSync(source).mtime);
      const warned = await structured('plan_import', { id: ids.swords, project: same });
      expect(codes(warned)).toContain('already-present');
      expect(warned.status).toBe('review');
    });

    it('plans a project by migration and a plugin into Plugins', async () => {
      const target = project('Both', '5.9');
      const migrated = await structured('plan_import', { id: ids.sample, project: target });
      expect(migrated.steps.join('\n')).toContain('Migrate');
      expect(migrated.operations[0].to).toBe(join(dirname(target), 'Content', 'Combat'));

      const plugin = await structured('plan_import', { id: ids.flock, project: target });
      expect(plugin.operations[0]).toMatchObject({
        from: join(library, 'Flock'),
        to: join(dirname(target), 'Plugins', 'Flock'),
      });
      expect(codes(plugin)).toContain('needs-compile');
      expect(codes(plugin)).not.toContain('plugin-needed');
    });

    it('blocks when two variants claim the same folder, or nothing is on disk', async () => {
      const target = project('Pick', '5.9');
      const variants = await structured('plan_import', { id: ids.multi, project: target });
      expect(codes(variants)).toContain('several-variants');
      expect(variants.status).toBe('blocked');
      const gone = await structured('plan_import', { id: ids.gone, project: target });
      expect(codes(gone)).toContain('not-on-disk');
    });

    it('refuses excluded assets and a project that is not there', async () => {
      const excluded = await server.call('plan_import', {
        id: ids.inbox,
        project: project('No', '5.9'),
      });
      expect(excluded.isError).toBe(true);
      const nowhere = await server.call('plan_import', {
        id: ids.swords,
        project: join(dir, 'no'),
      });
      expect(nowhere.isError).toBe(true);
      expect(nowhere.content[0].text).toContain('Project not found');
    });
  });

  it('offers every location when ORACLE_EXCLUDE is empty', async () => {
    const open = startServer({ ORACLE_DB: dbPath, ORACLE_EXCLUDE: '' });
    try {
      const result = await open.call('get_pack', { id: ids.inbox });
      expect(result.isError).toBeUndefined();
    } finally {
      await open.stop();
    }
  });

  describe('protocol', () => {
    const meta = (version: string, extra: Json = {}) => ({
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
      ...extra,
    });

    it('answers server/discover and stateless requests', async () => {
      const discovered = (await server.rpc('server/discover', meta('2026-07-28'))).result;
      expect(discovered).toMatchObject({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        cacheScope: 'private',
      });
      expect(discovered.ttlMs).toBeGreaterThan(0);
      const listed = (await server.rpc('tools/list', meta('2026-07-28'))).result;
      expect(listed).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
      expect(listed.tools.every((t: Json) => t.annotations.readOnlyHint === true)).toBe(true);
      const called = (
        await server.rpc(
          'tools/call',
          meta('2026-07-28', { name: 'get_pack', arguments: { id: ids.swords } }),
        )
      ).result;
      expect(called.resultType).toBe('complete');
      expect(called.structuredContent.id).toBe(ids.swords);
      expect(called._meta['io.modelcontextprotocol/serverInfo'].name).toBe('omnidex-oracle');
    });

    it('rejects an unknown revision, missing metadata and removed methods', async () => {
      const wrong = (await server.rpc('tools/list', meta('1900-01-01'))).error;
      expect(wrong.code).toBe(-32022);
      expect(wrong.data).toMatchObject({ requested: '1900-01-01' });
      expect(wrong.data.supported).toContain('2026-07-28');
      expect((await server.rpc('server/discover', {})).error.code).toBe(-32602);
      expect((await server.rpc('ping', meta('2026-07-28'))).error.code).toBe(-32601);
    });

    it('still negotiates the initialize handshake', async () => {
      const old = await server.rpc('initialize', { protocolVersion: '2025-06-18' });
      expect(old.result.protocolVersion).toBe('2025-06-18');
      expect(old.result.resultType).toBeUndefined();
      const unknown = await server.rpc('initialize', { protocolVersion: '2024-01-01' });
      expect(unknown.result.protocolVersion).toBe('2025-11-25');
      expect((await server.rpc('ping')).result).toEqual({});
    });
  });
});
