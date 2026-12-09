/**
 * The asset tools: find an owned pack, describe what is on disk, and plan how to bring it
 * into a project. All three only read. `plan_import` returns steps for the caller to run;
 * it never copies, and nothing here writes to the library or to a project.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import {
  classify,
  compareVersions,
  contentRoots,
  fold,
  holdsPackage,
  isPackage,
  isSourceModel,
  isWithin,
  numberedBase,
  parseVersion,
  placement,
  pluginNames,
  readHeaders,
  references,
  versionLabel,
  versionRange,
  walk,
} from './pack-layout.mjs';

const MAX_PATH = 259;
const PEEK = { maxFiles: 20_000, maxHeaders: 48, budgetMs: 8_000 };
const FULL = { maxFiles: 60_000, maxHeaders: 4_000, budgetMs: 30_000 };
const MAX_COMPARED = 5_000;
/** Copy tools keep a file's modified time; FAT rounds it to two seconds. */
const SAME_TIME_MS = 2_000;
/** A quick look at a folder wider than the indexed one, to see whether it is one pack. */
const WIDER = { maxFiles: 4_000, maxHeaders: 48, budgetMs: 8_000 };
/** Folders many packs ship a private copy of, taken from Epic's templates. */
const SHARED_FOLDERS = new Set(
  [
    'Characters',
    'FirstPerson',
    'LevelPrototyping',
    'Mannequin',
    'Mannequins',
    'StarterContent',
    'ThirdPerson',
    'ThirdPersonBP',
    'UE4_Mannequin',
  ].map((s) => s.toLowerCase()),
);
/** Words a listing title shares with most folder names, so they identify nothing. */
const TITLE_FILLER = new Set(
  'animation animations animset asset assets bundle collection complete edition game modular pack packs system unreal engine with'.split(
    ' ',
  ),
);

const nullable = (type) => ({ type: [type, 'null'] });
const strings = { type: 'array', items: { type: 'string' } };
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });
const list = (properties) => ({ type: 'array', items: object(properties) });

const idArg = { type: 'number', description: 'Asset id from search_assets' };

export const assetTools = [
  {
    name: 'search_assets',
    title: 'Search owned assets',
    description:
      'Search the OWNED asset library (packs, not courses): 3D models, materials, plugins, game ' +
      'systems, DCC scenes, meshes, texture sets and archives. Returns each match with the id ' +
      'that get_pack and plan_import take, plus name, type, marketplace title, size and path.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms' },
        limit: { type: 'number', description: 'Max hits, default 20' },
        type: { type: 'string', description: 'Only this asset type, such as unreal_pack' },
        ecosystem: { type: 'string', description: 'Only this ecosystem, such as unreal_engine' },
      },
      required: ['query'],
    },
    outputSchema: object({
      results: list({
        id: { type: 'number' },
        name: { type: 'string' },
        title: { type: 'string' },
        seller: nullable('string'),
        type: { type: 'string' },
        ecosystem: { type: 'string' },
        categories: strings,
        sizeBytes: nullable('number'),
        path: { type: 'string' },
        copies: list({ id: { type: 'number' }, path: { type: 'string' } }),
      }),
      notes: strings,
      excluded: { type: 'number' },
    }),
  },
  {
    name: 'get_pack',
    title: 'Describe one owned pack',
    description:
      'Everything needed to decide whether to use one pack: its path, what it is on disk ' +
      '(content folder, project, plugin or source models), the /Game folders its files expect, ' +
      'the engine versions they were saved with, size, marketplace listing, Fab ownership ' +
      'record and whether the listing suggests a newer version.',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'] },
    outputSchema: object({
      id: { type: 'number' },
      name: { type: 'string' },
      title: { type: 'string' },
      type: { type: 'string' },
      path: { type: 'string' },
      location: nullable('string'),
      kind: { enum: ['content', 'project', 'plugin', 'source', 'other', 'missing'] },
      size: object({ bytes: nullable('number'), partial: { type: 'boolean' } }),
      contentRoots: list({
        gamePath: { type: 'string' },
        source: { type: 'string' },
        savedWith: nullable('string'),
        partOf: nullable('string'),
      }),
      engine: object({
        oldestSaved: nullable('string'),
        newestSaved: nullable('string'),
        declared: nullable('string'),
        listingSupports: strings,
        headersRead: { type: 'number' },
        packageFiles: { type: 'number' },
      }),
      fab: object({ listingId: nullable('string'), inAccount: { type: ['boolean', 'null'] } }),
      listing: {
        anyOf: [
          { type: 'null' },
          object({
            title: { type: 'string' },
            seller: nullable('string'),
            url: nullable('string'),
            match: nullable('string'),
            reliable: { type: 'boolean' },
            updated: nullable('string'),
            checked: nullable('string'),
          }),
        ],
      },
      update: object({
        status: { enum: ['possible', 'none-found', 'unknown'] },
        reason: { type: 'string' },
      }),
      warnings: strings,
    }),
  },
  {
    name: 'plan_import',
    title: 'Plan a pack import',
    description:
      'Plan how to bring one pack into an Unreal project: what to copy where so its references ' +
      'resolve, what would be overwritten, whether the engine version allows it, which ' +
      'references or plugins are missing, and the steps in order. Read-only: it changes ' +
      'nothing. Do not run the steps while status is "blocked". Paths in the steps are ' +
      'literal text: quote them for your shell.',
    inputSchema: {
      type: 'object',
      properties: {
        id: idArg,
        project: { type: 'string', description: 'Path to the target .uproject or its folder' },
        scope: {
          enum: ['indexed', 'pack'],
          description:
            'indexed (default): plan only the folder this asset is indexed at. pack: when ' +
            'that folder is part of a larger pack on disk, plan the whole pack.',
        },
      },
      required: ['id', 'project'],
    },
    outputSchema: object({
      id: { type: 'number' },
      name: { type: 'string' },
      kind: { enum: ['content', 'project', 'plugin', 'source', 'other', 'missing'] },
      project: object({ file: { type: 'string' }, engine: nullable('string') }),
      status: { enum: ['ready', 'review', 'blocked'] },
      operations: list({
        from: { type: 'string' },
        to: { type: 'string' },
        files: { type: 'number' },
      }),
      conflicts: list({
        code: { type: 'string' },
        severity: { enum: ['blocker', 'warning'] },
        message: { type: 'string' },
      }),
      missing: list({
        gamePath: { type: 'string' },
        packages: { type: 'number' },
        examples: strings,
      }),
      alreadyInProject: { type: 'number' },
      steps: strings,
      checked: object({
        packageFiles: { type: 'number' },
        headersRead: { type: 'number' },
        complete: { type: 'boolean' },
      }),
    }),
  },
];

/** A refusal or bad input: reported to the caller as a tool error, not a crash. */
const refuse = (text) => ({ text, isError: true });

const sizeLabel = (bytes) =>
  !bytes ? '—' : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;

function parseList(json) {
  try {
    const value = JSON.parse(json ?? '[]');
    return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function readDescriptor(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/** True when the listing's distinctive words mostly appear in the folder path. */
function titleFitsPath(title, path) {
  const flat = path.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
  const words = title
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 3 && !TITLE_FILLER.has(w));
  if (words.length === 0) return true;
  return words.filter((w) => flat.includes(w)).length * 2 > words.length;
}

function listingOf(row) {
  if (!row.orbital_title) return null;
  const type = row.orbital_match_type ?? null;
  const confidence = row.orbital_match_confidence;
  const reliable =
    type === 'manual' ||
    (type !== 'low' &&
      !(typeof confidence === 'number' && confidence < 0.6) &&
      titleFitsPath(row.orbital_title, row.file_path));
  const match =
    type && typeof confidence === 'number' ? `${type} (${confidence.toFixed(2)})` : type;
  return {
    title: row.orbital_title,
    seller: row.orbital_seller_name ?? null,
    url: row.marketplace_url ?? row.orbital_source_url ?? null,
    match,
    reliable,
    updated: row.orbital_last_modified ?? null,
    checked: row.orbital_last_checked_timestamp ?? null,
  };
}

/** The highest engine version named in `["UE 4.18–5.07"]`-style listing data. */
function newestListed(supports) {
  let max = null;
  for (const m of supports.join(' ').matchAll(/(\d+)\.(\d+)/g)) {
    const v = { major: Number(m[1]), minor: Number(m[2]) };
    if (!max || compareVersions(v, max) > 0) max = v;
  }
  return max;
}

function updateOf(listing, supports, newestSaved) {
  const unknown = (reason) => ({ status: 'unknown', reason });
  if (!listing) return unknown('No marketplace listing is recorded for this pack.');
  if (!listing.reliable) return unknown('The recorded listing may be a wrong match.');
  const listed = newestListed(supports);
  if (!listed) return unknown('The listing records no engine versions.');
  if (!newestSaved) return unknown('No file in this copy states the engine it was saved with.');
  const as = listing.checked ? ` (listing read ${listing.checked.slice(0, 10)})` : '';
  return compareVersions(listed, newestSaved) > 0
    ? {
        status: 'possible',
        reason: `The listing supports up to UE ${versionLabel(listed)}; the newest file read here was saved with ${versionLabel(newestSaved)}${as}. A listing can add engine support without new files, so check it before replacing anything.`,
      }
    : {
        status: 'none-found',
        reason: `The listing names no engine newer than the ${versionLabel(newestSaved)} this copy was saved with${as}.`,
      };
}

/** The asset tools' settings, from the environment variables the Oracle documents. */
export function assetToolOptions(env) {
  return {
    exclude: (env.ORACLE_EXCLUDE ?? 'telegram')
      .split(';')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    engineRoot:
      env.ORACLE_ENGINE_ROOT ?? join(env.ProgramFiles ?? 'C:/Program Files', 'Epic Games'),
  };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db opened read-only
 * @param {{search: {assets: Function}, exclude: string[], engineRoot: string}} options
 *   `exclude`: lower-case substrings; assets whose path or scan location matches are not
 *   offered by any of these tools. `engineRoot`: folder holding the `UE_x.y` installs.
 */
export function createAssetTools(db, { search, exclude, engineRoot }) {
  function locations() {
    const rows = db.prepare('SELECT * FROM scan_locations').all();
    return new Map(rows.map((r) => [r.id, r]));
  }

  function excludedBy(path, location) {
    const hay = `${path}\n${location?.name ?? ''}\n${location?.path ?? ''}`.toLowerCase();
    return exclude.find((pattern) => hay.includes(pattern)) ?? null;
  }

  /** The asset row with its location, or the refusal to hand back. */
  function load(rawId) {
    const given = typeof rawId === 'string' ? rawId.trim() : rawId;
    const id = typeof given === 'number' || /^\d+$/.test(String(given)) ? Number(given) : NaN;
    if (typeof given === 'boolean' || !Number.isInteger(id)) {
      return { refusal: refuse('id must be a number from search_assets.') };
    }
    const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
    if (!row) return { refusal: refuse(`No asset has id ${id}.`) };
    if (row.content_format === 'course') {
      return { refusal: refuse(`Asset ${id} is a course, not a pack. Use search_lessons.`) };
    }
    const location = locations().get(row.scan_location_id) ?? null;
    const pattern = excludedBy(row.file_path, location);
    if (pattern) {
      return {
        refusal: refuse(
          `Asset ${id} is excluded from the asset tools: its path or location matches "${pattern}" (ORACLE_EXCLUDE).`,
        ),
      };
    }
    return { row, location };
  }

  function searchAssets(args) {
    const limit = args.limit;
    // Fetch extra so collapsing copies and exclusions still fill the limit.
    const { rows, notes, empty } = search.assets(String(args.query ?? ''), limit * 3, {
      type: args.type ? String(args.type) : '',
      ecosystem: args.ecosystem ? String(args.ecosystem) : '',
    });
    if (empty) return refuse('Empty query.');
    const where = locations();
    const offered = rows.filter((r) => !excludedBy(r.file_path, where.get(r.scan_location_id)));
    const excluded = rows.length - offered.length;
    // One entry per pack: the same pack copied into several folders (same title and size)
    // used to take several of the top slots. Extra paths are listed under the first. The
    // title is the marketplace one when known, so a copy kept under a short folder name
    // ("Cinemotion") folds into the one named in full.
    const groups = new Map();
    for (const r of offered) {
      const title = String(r.orbital_title ?? r.name)
        .trim()
        .toLowerCase();
      const key = `${title}\u0000${r.file_size}`;
      const group = groups.get(key);
      if (group) group.copies.push({ id: r.id, path: r.file_path });
      else {
        groups.set(key, {
          id: r.id,
          name: r.name,
          title: r.orbital_title ?? r.name,
          seller: r.orbital_seller_name ?? null,
          type: r.asset_type,
          ecosystem: r.ecosystem,
          categories: parseList(r.orbital_categories),
          sizeBytes: r.file_size || null,
          path: r.file_path,
          copies: [],
        });
      }
    }
    const results = [...groups.values()].slice(0, limit);
    // How a query was loosened names words from the index. When every match was left
    // out, those words come from excluded assets, so they are not repeated.
    const allNotes = offered.length > 0 || excluded === 0 ? [...notes] : [];
    if (excluded > 0) allNotes.push(`${excluded} match(es) left out by ORACLE_EXCLUDE.`);
    const body = results.length
      ? results
          .map((r) => {
            const title = r.title !== r.name ? ` ("${r.title}")` : '';
            const by = r.seller ? ` by ${r.seller}` : '';
            const cats = r.categories.length ? `, ${r.categories.join('/')}` : '';
            const copies = r.copies.map((c) => `\n  also at ${c.path} (id ${c.id})`).join('');
            const facts = `${r.ecosystem}, ${r.type}${cats}, ${sizeLabel(r.sizeBytes)}`;
            return `${r.name}${title}${by} — ${facts} [id ${r.id}]\n  ${r.path}${copies}`;
          })
          .join('\n')
      : 'No owned assets matched.';
    return {
      text: [...allNotes.map((n) => `Note: ${n}`), body].join('\n'),
      structured: { results, notes: allNotes, excluded },
    };
  }

  /** Walk a pack and read enough headers to say what it is and where it belongs. */
  async function analyze(path, effort) {
    const walked = walk(path, effort);
    const empty = {
      walked,
      kind: 'missing',
      descriptors: [],
      declared: null,
      base: path,
      headers: new Map(),
      attempted: 0,
      unreadable: [],
      packageFiles: 0,
      roots: [],
      strays: [],
    };
    if (!walked.exists) return empty;
    const { kind, descriptors } = classify(walked.files);
    const descriptor = descriptors[0] ?? null;
    const base = descriptor ? dirname(descriptor) : path;
    const json = descriptor ? readDescriptor(descriptor) : null;
    const declared = json?.EngineAssociation ?? json?.EngineVersion ?? null;
    const inScope =
      kind === 'project' || kind === 'plugin'
        ? walked.files.filter((f) => isWithin(f, join(base, 'Content')))
        : walked.files;
    const { headers, attempted, unreadable } = await readHeaders(inScope, effort);
    let roots = [];
    let strays = [];
    if (kind === 'content') {
      ({ roots, strays } = contentRoots(headers));
      // The files may name a root above the indexed folder (the pack was indexed at a
      // subfolder, or a category folder shares its name with a folder in the pack). The
      // indexed folder is what was asked for, so it stays the root, at the place its
      // path gives it; the wider one is kept for a caller that asks for the whole pack.
      roots = roots.map((root) => {
        const above = !root.isFile && isWithin(path, root.source);
        if (!above || fold(root.source) === fold(path)) return root;
        const below = relative(root.source, path).split(sep);
        return {
          ...root,
          source: path,
          target: [root.target, ...below].join('/'),
          mountDir: null,
          wider: root,
        };
      });
    } else if (kind === 'project') {
      // A project already mirrors /Game under Content.
      const content = join(base, 'Content');
      const tops = new Map();
      for (const file of inScope.filter(isPackage)) {
        const first = resolve(file)
          .slice(resolve(content).length + 1)
          .split(/[\\/]/);
        const isFile = first.length === 1;
        const target = isFile ? basename(first[0], extname(first[0])) : first[0];
        const root = tops.get(target) ?? {
          mount: 'Game',
          target,
          source: join(content, first[0]),
          isFile,
          mountDir: content,
          files: 0,
          headers: [],
        };
        root.files++;
        const header = headers.get(file);
        if (header) root.headers.push(header);
        tops.set(target, root);
      }
      roots = [...tops.values()].sort((a, b) => b.files - a.files);
    }
    return {
      walked,
      kind,
      descriptors,
      declared: typeof declared === 'string' && declared ? declared : null,
      base,
      headers,
      attempted,
      unreadable,
      packageFiles: inScope.filter(isPackage).length,
      roots,
      strays,
    };
  }

  /**
   * Whether the files around the indexed folder agree that `wide` is one pack. Asked
   * before a plan takes the whole of it: a category folder that shares its name with a
   * folder inside the pack would otherwise bring every pack beside it along.
   */
  async function isOnePack(wide, indexed) {
    const around = walk(wide.source, WIDER).files.filter(
      (f) => isPackage(f) && !isWithin(f, indexed),
    );
    const { headers: sampled } = await readHeaders(around, WIDER);
    let judged = 0;
    let agree = 0;
    for (const [file, header] of sampled) {
      const p = placement(file, header);
      if (!p) continue;
      judged++;
      if (
        fold(p.source) === fold(wide.source) &&
        p.mount === wide.mount &&
        p.target.toLowerCase() === wide.target.toLowerCase()
      ) {
        agree++;
      }
    }
    return judged === 0 || agree >= judged * 0.8;
  }

  const gamePath = (root) => `/${root.mount}/${root.target}`;

  const unreadableNote = (files) =>
    `${files.length} file(s) could not be read as Unreal packages (an unfetched or damaged download?), for example ${files.slice(0, 3).join('; ')}. Nothing is known about what they need.`;

  function ownership(row) {
    const listingId = row.fab_listing_uid || row.orbital_fab_id || row.fab_item_id || null;
    let inAccount = null;
    try {
      const hit = db
        .prepare(
          "SELECT 1 FROM fab_library_items WHERE listing_uid = ? OR lower(replace(local_path, '\\', '/')) = ?",
        )
        .get(listingId ?? '', fold(row.file_path));
      if (hit) inAccount = true;
    } catch {
      // An older database has no Fab library table: ownership stays unknown.
    }
    return { listingId, inAccount };
  }

  async function getPack(args) {
    const { row, location, refusal } = load(args.id);
    if (refusal) return refusal;
    const a = await analyze(row.file_path, PEEK);
    const { min, max } = versionRange(a.headers.values());
    const supports = parseList(row.orbital_supported_versions);
    const listing = listingOf(row);
    const fab = ownership(row);
    const warnings = [];
    if (a.kind === 'missing') warnings.push('The folder is not on disk now.');
    if (a.unreadable.length > 0) warnings.push(unreadableNote(a.unreadable));
    if (a.descriptors.length > 1) {
      warnings.push(
        `The folder holds ${a.descriptors.length} variants: ${a.descriptors.join('; ')}`,
      );
    }
    if (a.kind === 'content' && a.roots.length === 0) {
      warnings.push('No file read here names its own path, so the /Game folder is unknown.');
    }
    if (listing && !listing.reliable) {
      warnings.push(`The marketplace match "${listing.title}" may be wrong for this folder.`);
    }
    if (!fab.inAccount) {
      warnings.push(
        'Omnidex has no record that your Fab account owns this pack. Confirm the licence before shipping it.',
      );
    }
    if (a.walked.truncated || a.attempted < a.packageFiles) {
      warnings.push(
        `Engine versions come from ${a.headers.size} of ${a.walked.truncated ? 'more than ' : ''}${a.packageFiles} package files; plan_import reads more.`,
      );
    }
    const pack = {
      id: row.id,
      name: row.name,
      title: row.display_title || row.orbital_title || row.name,
      type: row.asset_type,
      path: row.file_path,
      location: location?.name ?? null,
      kind: a.kind,
      size: { bytes: row.file_size || null, partial: Boolean(row.file_size_is_partial) },
      contentRoots: a.roots.map((r) => ({
        gamePath: gamePath(r),
        source: r.source,
        savedWith: versionLabel(versionRange(r.headers).max),
        partOf: r.wider?.source ?? null,
      })),
      engine: {
        oldestSaved: versionLabel(min),
        newestSaved: versionLabel(max),
        declared: a.declared,
        listingSupports: supports,
        headersRead: a.headers.size,
        packageFiles: a.packageFiles,
      },
      fab,
      listing,
      update: updateOf(listing, supports, max),
      warnings,
    };
    const lines = [
      `[id ${pack.id}] ${pack.title} — ${pack.kind}, ${sizeLabel(pack.size.bytes)}${pack.size.partial ? ' (partial)' : ''}`,
      `Path: ${pack.path}`,
      ...pack.contentRoots.map(
        (r) =>
          `Expects ${r.gamePath}${r.savedWith ? ` (saved with ${r.savedWith})` : ''} ← ${r.source}${r.partOf ? ` (part of ${r.partOf})` : ''}`,
      ),
      `Engine: saved ${pack.engine.oldestSaved ?? '?'} to ${pack.engine.newestSaved ?? '?'}${a.declared ? `, declared ${a.declared}` : ''}${supports.length ? `, listing ${supports.join(', ')}` : ''}`,
      `Fab: ${fab.listingId ?? 'no listing id'}, ${fab.inAccount ? 'in your account' : 'ownership not recorded'}`,
      `Update: ${pack.update.status} — ${pack.update.reason}`,
      ...warnings.map((w) => `Warning: ${w}`),
    ];
    return { text: lines.join('\n'), structured: pack };
  }

  /** The target .uproject, from its own path or the folder that holds exactly one. */
  function findProject(input) {
    const path = resolve(String(input ?? ''));
    if (!input || !existsSync(path))
      return { refusal: refuse(`Project not found: ${input ?? ''}`) };
    let file = path;
    if (statSync(path).isDirectory()) {
      const found = readdirSync(path).filter((n) => /\.uproject$/i.test(n));
      if (found.length !== 1) {
        return {
          refusal: refuse(`${path} holds ${found.length} .uproject files; pass the one you mean.`),
        };
      }
      file = join(path, found[0]);
    }
    if (!/\.uproject$/i.test(file)) return { refusal: refuse(`Not a .uproject file: ${file}`) };
    const json = readDescriptor(file);
    if (!json) return { refusal: refuse(`Could not read ${file} as a project file.`) };
    return {
      file,
      dir: dirname(file),
      engine: parseVersion(json.EngineAssociation),
      association: json.EngineAssociation ?? '',
    };
  }

  /** Where each root goes, and what is already there. */
  function copyOperation(from, to, isFile, packFiles, packPath, conflict) {
    const inPack = !isFile && isWithin(from, packPath) && !packFiles.truncated;
    const walked = isFile || inPack ? null : walk(from, FULL);
    const truncated = walked?.truncated ?? false;
    const files = isFile
      ? [from]
      : inPack
        ? packFiles.files.filter((f) => isWithin(f, from))
        : walked.files;
    let longest = '';
    let same = 0;
    const different = [];
    const occupied = existsSync(to);
    let compared = 0;
    for (const file of files) {
      const target = isFile ? to : join(to, resolve(file).slice(resolve(from).length + 1));
      if (target.length > longest.length) longest = target;
      if (!occupied || compared >= MAX_COMPARED || !existsSync(target)) continue;
      compared++;
      try {
        const there = statSync(target);
        const here = statSync(file);
        const sameFile =
          there.size === here.size && Math.abs(there.mtimeMs - here.mtimeMs) <= SAME_TIME_MS;
        if (sameFile) same++;
        else different.push(target);
      } catch {
        different.push(target);
      }
    }
    if (occupied && (truncated || compared >= MAX_COMPARED)) {
      conflict(
        'overwrite-check-incomplete',
        'blocker',
        `${to} exists and the pack has too many files to compare them all; compare by hand.`,
      );
    }
    if (different.length > 0) {
      conflict(
        'would-overwrite',
        'blocker',
        `${different.length} file(s) under ${to} differ from the pack's, for example ${different.slice(0, 3).join('; ')}.`,
      );
    } else if (same > 0) {
      conflict(
        'already-present',
        'warning',
        `${same} file(s) of the same size and date are already in ${to}.`,
      );
    } else if (occupied) {
      conflict('destination-exists', 'warning', `${to} exists and would receive the pack's files.`);
    }
    if (longest.length > MAX_PATH) {
      conflict(
        'path-too-long',
        'blocker',
        `The longest destination path is ${longest.length} characters (limit ${MAX_PATH}): ${longest}`,
      );
    }
    return { from, to, files: files.length };
  }

  async function planImport(args) {
    const { row, location, refusal } = load(args.id);
    if (refusal) return refusal;
    const project = findProject(args.project);
    if (project.refusal) return project.refusal;
    const scope = args.scope ?? 'indexed';
    if (scope !== 'indexed' && scope !== 'pack') {
      return refuse('scope must be "indexed" or "pack".');
    }

    const a = await analyze(row.file_path, FULL);
    const conflicts = [];
    const conflict = (code, severity, message) => {
      if (!conflicts.some((c) => c.code === code && c.message === message)) {
        conflicts.push({ code, severity, message });
      }
    };
    const operations = [];
    const content = join(project.dir, 'Content');
    let roots = a.roots;
    const missing = new Map();
    let alreadyInProject = 0;

    if (isWithin(row.file_path, project.dir)) {
      conflict('pack-inside-project', 'blocker', 'The pack is already inside the target project.');
    }
    const inLibrary = [...locations().values()].find((l) => isWithin(project.dir, l.path));
    if (isWithin(project.dir, row.file_path) || inLibrary) {
      conflict(
        'project-in-library',
        'blocker',
        `The target project is inside ${inLibrary ? `the scan location ${inLibrary.path}` : 'the pack itself'}. The library is never written to.`,
      );
    }
    const outside = a.descriptors.length
      ? a.walked.files.filter((f) => isPackage(f) && !isWithin(f, a.base)).length
      : 0;
    if (outside > 0) {
      conflict(
        'files-outside-descriptor',
        'warning',
        `${outside} package file(s) in the indexed folder lie outside ${a.base} and are not part of this plan.`,
      );
    }
    if (a.kind === 'missing') conflict('not-on-disk', 'blocker', `Not on disk: ${row.file_path}`);
    if (a.kind === 'other') {
      conflict(
        'nothing-to-import',
        'blocker',
        'No Unreal content, plugin, project or model file found.',
      );
    }
    if (a.descriptors.length > 1) {
      conflict(
        'several-variants',
        'blocker',
        `The folder holds ${a.descriptors.length} variants; index and pick one: ${a.descriptors.join('; ')}`,
      );
    }
    if (a.kind === 'content' && roots.length === 0) {
      conflict(
        'unknown-content-path',
        'blocker',
        'No package names its own path, so the destination under Content cannot be known.',
      );
    }

    // A folder that is part of a larger pack: take the whole pack only when asked, and
    // only when the files around it agree that it is one pack.
    const widened = [];
    for (const [i, root] of roots.entries()) {
      if (!root.wider || scope === 'indexed') continue;
      const at = `${root.wider.source} (${gamePath(root.wider)})`;
      if (await isOnePack(root.wider, row.file_path)) {
        roots = roots.with(i, root.wider);
        widened.push(root.wider);
        conflict(
          'content-outside-indexed-folder',
          'warning',
          `The plan takes the whole of ${at}, which reaches outside the indexed folder; check it holds only this pack.`,
        );
      } else {
        conflict(
          'narrowed-to-indexed-folder',
          'warning',
          `${at} holds other packs as well, so only the indexed folder is planned.`,
        );
      }
    }
    const packRoots = roots;

    // References: what the files point at under /Game that the pack or project must hold.
    // A folder found beside the pack joins the copy list, and its own references and
    // engine versions are read in turn.
    const headers = new Map(a.headers);
    const filesOf = new Map();
    const rootFiles = (root) => {
      let index = filesOf.get(root);
      if (!index) {
        const list = root.isFile
          ? [root.source]
          : isWithin(root.source, row.file_path) && !a.walked.truncated
            ? a.walked.files.filter((f) => isWithin(f, root.source))
            : walk(root.source, FULL).files;
        // Package paths as other files write them: no extension, and a numbered name
        // also under the text before its number.
        const packages = new Set();
        const folders = new Set();
        for (const file of list.map(fold)) {
          if (isPackage(file)) {
            const path = file.slice(0, file.lastIndexOf('.'));
            packages.add(path);
            const base = numberedBase(path);
            if (base) packages.add(base);
          }
          for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1)) {
            const folder = file.slice(0, at);
            if (folders.has(folder)) break;
            folders.add(folder);
          }
        }
        index = { list, packages, folders };
        filesOf.set(root, index);
      }
      return index;
    };
    const mountDirs = [...new Set(packRoots.map((r) => r.mountDir).filter(Boolean))];
    const listing = new Map();
    const holds = (dir, parts) =>
      holdsPackage(join(dir, ...parts.slice(0, -1)), parts.at(-1), listing);
    const companions = new Map();
    const seen = new Set();
    // Files beyond the indexed folder that join the plan are read as well: what they
    // reference and the engine they were saved with count as much as the rest.
    const beyond = { packages: 0, attempted: 0, unreadable: [] };
    let inRestOfPack = 0;
    async function takeIn(root) {
      const files = rootFiles(root).list.filter((f) => isPackage(f) && !isWithin(f, row.file_path));
      const more = await readHeaders(files, FULL);
      beyond.packages += files.length;
      beyond.attempted += more.attempted;
      beyond.unreadable.push(...more.unreadable);
      for (const [file, header] of more.headers) {
        root.headers.push(header);
        headers.set(file, header);
      }
      for (const next of references(more.headers).game) pending.push(next.rest);
    }
    async function resolveReference(rest) {
      const parts = rest.split('/');
      const lower = rest.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      const owner = [...roots, ...companions.values()].find((r) => {
        const t = r.target.toLowerCase();
        return r.mount === 'Game' && (r.isFile ? lower === t : lower.startsWith(`${t}/`));
      });
      if (owner) {
        if (owner.isFile) return;
        const tail = parts.slice(owner.target.split('/').length).join('/');
        const { packages, folders } = rootFiles(owner);
        const inPack = fold(join(owner.source, ...tail.split('/')));
        if (packages.has(inPack) || folders.has(inPack)) return;
      }
      if (holds(content, parts)) {
        alreadyInProject++;
        return;
      }
      // A folder path held in a property, not a package.
      if (existsSync(join(content, ...parts))) return;
      // The pack's own Content folder may hold it in a sibling of what is indexed.
      const beside =
        !owner &&
        a.kind !== 'plugin' &&
        parts.length > 1 &&
        mountDirs.find((dir) => holds(dir, parts));
      if (beside) {
        const source = join(beside, parts[0]);
        const companion = {
          mount: 'Game',
          target: parts[0],
          source,
          isFile: false,
          mountDir: beside,
          headers: [],
        };
        companions.set(fold(source), companion);
        await takeIn(companion);
        return;
      }
      const larger = roots.find(
        (r) => r.wider?.mount === 'Game' && lower.startsWith(`${r.wider.target.toLowerCase()}/`),
      );
      const within = larger && parts.slice(larger.wider.target.split('/').length);
      if (within?.length && holds(larger.wider.source, within)) inRestOfPack++;
      const top = parts.length > 1 ? `/Game/${parts[0]}` : '/Game';
      const group = missing.get(top) ?? { gamePath: top, packages: 0, examples: [] };
      group.packages++;
      if (group.examples.length < 3) group.examples.push(`/Game/${rest}`);
      missing.set(top, group);
    }
    const pending = references(a.headers).game.map((r) => r.rest);
    for (const root of widened) await takeIn(root);
    for (let i = 0; i < pending.length; i++) await resolveReference(pending[i]);
    for (const root of roots.filter((r) => r.wider)) {
      const into = inRestOfPack > 0 ? ` ${inRestOfPack} missing reference(s) point into it.` : '';
      conflict(
        'part-of-larger-pack',
        'warning',
        `The indexed folder is part of ${root.wider.source} (${gamePath(root.wider)}). Only the indexed folder is planned.${into} Pass scope "pack" to plan the whole pack.`,
      );
    }
    if (a.kind === 'content' || a.kind === 'project') roots = [...roots, ...companions.values()];
    const refs = references(headers);
    const unreadable = [...a.unreadable, ...beyond.unreadable];
    if (unreadable.length > 0) {
      conflict('unreadable-packages', 'warning', unreadableNote(unreadable));
    }

    // Destinations.
    const targets = new Map();
    if (a.kind === 'content' || a.kind === 'project') {
      for (const root of roots) {
        if (root.mount !== 'Game') {
          conflict(
            'plugin-content-without-descriptor',
            'blocker',
            `Files under ${root.source} expect the plugin mount /${root.mount}, but no .uplugin came with them.`,
          );
          continue;
        }
        const pattern = exclude.find((x) => root.source.toLowerCase().includes(x));
        if (pattern) {
          conflict(
            'excluded-source',
            'blocker',
            `${root.source} matches "${pattern}" (ORACLE_EXCLUDE) and is left out.`,
          );
          continue;
        }
        if (location && isWithin(location.path, root.source) && !root.isFile) {
          conflict(
            'unsafe-content-root',
            'blocker',
            `The files name ${root.source} as their root, which is the whole scan location. Copy by hand.`,
          );
          continue;
        }
        if (!isWithin(root.source, row.file_path) && !isWithin(row.file_path, root.source)) {
          conflict(
            'content-outside-indexed-folder',
            'warning',
            `${root.source} is outside the indexed folder and is planned because the pack's files reference it; check it belongs to this pack.`,
          );
        }
        const to =
          join(content, ...root.target.split('/')) + (root.isFile ? extname(root.source) : '');
        const clash = targets.get(fold(to));
        if (clash) {
          conflict(
            'several-variants',
            'blocker',
            `Two folders both belong at ${gamePath(root)}: ${clash.source} (saved ${versionLabel(versionRange(clash.headers).max) ?? '?'}) and ${root.source} (saved ${versionLabel(versionRange(root.headers).max) ?? '?'}). Index and pick one.`,
          );
          continue;
        }
        if (isWithin(to, root.source) || isWithin(root.source, to)) {
          conflict(
            'source-is-destination',
            'blocker',
            `${root.source} and ${to} are the same place or inside one another.`,
          );
          continue;
        }
        targets.set(fold(to), root);
        const outer = roots.find((r) => r !== root && !r.isFile && isWithin(root.source, r.source));
        if (outer) {
          conflict(
            'copied-twice',
            'warning',
            `${root.source} is inside ${outer.source}, but its files name ${gamePath(root)}: it is copied to both places.`,
          );
        }
        if (SHARED_FOLDERS.has(root.target.split('/')[0].toLowerCase())) {
          conflict(
            'shared-template-folder',
            'warning',
            `${gamePath(root)} is a folder many packs ship their own copy of; check it against the project's.`,
          );
        }
        operations.push(
          copyOperation(root.source, to, root.isFile, a.walked, row.file_path, conflict),
        );
      }
    } else if (a.kind === 'plugin' && a.descriptors.length === 1) {
      const name = basename(a.descriptors[0], extname(a.descriptors[0]));
      const to = join(project.dir, 'Plugins', name);
      operations.push(copyOperation(a.base, to, false, a.walked, row.file_path, conflict));
      if (existsSync(join(a.base, 'Source'))) {
        conflict(
          'needs-compile',
          'warning',
          'The plugin has C++ source: the project needs the build tools, and the plugin must compile for this engine.',
        );
      }
    }
    const strays = a.strays.length;
    if (strays > 0) {
      conflict(
        'odd-paths',
        'warning',
        `${strays} file group(s) name a different path than the rest and get no copy step of their own.`,
      );
    }

    // Engine version.
    const newest = versionRange(headers.values()).max ?? parseVersion(a.declared) ?? null;
    if (!project.engine) {
      conflict(
        'project-engine-unknown',
        'warning',
        `The project's EngineAssociation "${project.association}" is not a version number; compare by hand.`,
      );
    } else if (newest && compareVersions(newest, project.engine) > 0) {
      conflict(
        'engine-too-new',
        'blocker',
        `Files were saved with UE ${versionLabel(newest)}; a ${versionLabel(project.engine)} project cannot load them.`,
      );
    }
    if (!newest && a.packageFiles > 0) {
      conflict('pack-engine-unknown', 'warning', 'No package states the engine it was saved with.');
    }

    // Plugins the files point into.
    const own = new Set(a.roots.map((r) => r.mount.toLowerCase()));
    if (a.kind === 'plugin') {
      for (const d of a.descriptors) own.add(basename(d, extname(d)).toLowerCase());
    }
    const wanted = [...refs.mounts.keys()].filter((m) => !own.has(m.toLowerCase()));
    if (wanted.length > 0) {
      const installed = pluginNames(join(project.dir, 'Plugins'));
      if (project.engine) {
        const engine = join(engineRoot, `UE_${versionLabel(project.engine)}`, 'Engine', 'Plugins');
        for (const name of pluginNames(engine)) installed.add(name);
      }
      const shipped = a.kind === 'project' ? pluginNames(join(a.base, 'Plugins')) : new Set();
      for (const mount of wanted.filter((m) => !installed.has(m.toLowerCase()))) {
        const where = shipped.has(mount.toLowerCase())
          ? ` The pack ships it under ${join(a.base, 'Plugins')}; plan that plugin separately.`
          : '';
        conflict(
          'plugin-needed',
          'warning',
          `${refs.mounts.get(mount)} file(s) reference the plugin mount /${mount}, not found in the project or engine.${where}`,
        );
      }
    }

    const missingList = [...missing.values()].sort((x, y) => y.packages - x.packages).slice(0, 20);
    if (missingList.length > 0) {
      conflict(
        'missing-references',
        'warning',
        `References not found in the pack or project: ${missingList.map((m) => `${m.gamePath} (${m.packages})`).join(', ')}.`,
      );
    }
    if (!ownership(row).inAccount) {
      conflict(
        'ownership-not-recorded',
        'warning',
        'Omnidex has no record that your Fab account owns this pack. Confirm the licence before shipping it.',
      );
    }
    const packageFiles = a.packageFiles + beyond.packages;
    const allTried = a.attempted + beyond.attempted >= packageFiles;
    const complete = !a.walked.truncated && allTried && unreadable.length === 0;
    if (a.walked.truncated || !allTried) {
      conflict(
        'partial-check',
        'warning',
        `Only ${headers.size} of ${a.walked.truncated ? 'more than ' : ''}${packageFiles} package files were read.`,
      );
    }

    const status = conflicts.some((c) => c.severity === 'blocker')
      ? 'blocked'
      : conflicts.length > 0
        ? 'review'
        : 'ready';
    const plan = {
      id: row.id,
      name: row.name,
      kind: a.kind,
      project: { file: project.file, engine: versionLabel(project.engine) },
      status,
      operations,
      conflicts,
      missing: missingList,
      alreadyInProject,
      steps: status === 'blocked' ? [] : steps(a, project, operations, newest),
      checked: { packageFiles, headersRead: headers.size, complete },
    };
    const lines = [
      `${plan.status.toUpperCase()}: ${plan.name} (${plan.kind}) → ${project.file} (UE ${plan.project.engine ?? '?'})`,
      ...plan.conflicts.map((c) => `${c.severity}: ${c.message}`),
      ...plan.operations.map((o) => `copy ${o.files} file(s): ${o.from} → ${o.to}`),
      ...plan.steps.map((s, i) => `${i + 1}. ${s}`),
    ];
    return { text: lines.join('\n'), structured: plan };
  }

  function steps(a, project, operations, newest) {
    const name = basename(project.file, '.uproject');
    if (a.kind === 'source') {
      const models = a.walked.files.filter(isSourceModel);
      return [
        `Open ${name} in the editor.`,
        `Import the ${models.length} model file(s) from ${a.base} with Interchange (Content Browser → Import), into a new folder under /Game. Start with ${models.slice(0, 5).join('; ')}.`,
        'Check scale, skeleton and materials, then save.',
      ];
    }
    const out = [`Close the editor if it has ${name} open.`];
    if (a.kind === 'project') {
      out.push(
        `Preferred: open ${a.descriptors[0]} in UE ${versionLabel(newest) ?? a.declared ?? '?'} and use Asset Actions → Migrate on the folders below, into ${join(project.dir, 'Content')}. A plain copy leaves behind project settings such as input mappings and collision channels.`,
      );
    }
    const except =
      a.kind === 'plugin' ? ', without any Intermediate or Saved folder at its top' : '';
    for (const o of operations) {
      out.push(`Copy ${o.from} to ${o.to}${except} (copy only; leave the library as it is).`);
    }
    if (a.kind === 'plugin') {
      out.push(`Open ${name}, enable the plugin and let the editor build it if it asks.`);
    } else {
      out.push(`Open ${name} and run Fix Up Redirectors on the new folders.`);
    }
    if (newest && project.engine && compareVersions(newest, project.engine) < 0) {
      const editor = join(
        engineRoot,
        `UE_${versionLabel(project.engine)}`,
        'Engine',
        'Binaries',
        'Win64',
        'UnrealEditor-Cmd.exe',
      );
      const folders = operations.map((o) => o.to).join('+');
      out.push(
        a.kind !== 'plugin' && existsSync(editor)
          ? `With the editor closed, resave for UE ${versionLabel(project.engine)} with the ResavePackages commandlet. Program: ${editor}. Arguments: the project file ${project.file}, then -run=ResavePackages, -unattended and -PackageFolder= followed by ${folders}`
          : `Resave the copied assets in UE ${versionLabel(project.engine)}.`,
      );
    }
    out.push(
      'Read the output log for load errors, and refresh any asset index that mirrors the project.',
    );
    return out;
  }

  const byName = { search_assets: searchAssets, get_pack: getPack, plan_import: planImport };
  return {
    names: new Set(Object.keys(byName)),
    call: (name, args) => byName[name](args),
  };
}
