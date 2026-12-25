/**
 * What a pack folder on disk is, and where its files have to land in a project. Reads
 * only: directory listings and package headers.
 *
 * References between Unreal packages are paths, so a loose content folder works only when
 * it is copied to the `/Game/...` path its own files name. That path is read from the
 * files: each package lists its own name, and matching it against the file's location
 * says which folder on disk stands for which folder under `/Game`, even when the pack was
 * renamed or only one of its subfolders is indexed.
 */
import { readdirSync, statSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { HEADER_BYTES, readPackageHeader } from './uasset.mjs';

/** Build output and caches at the root of a project or plugin: never what a pack ships. */
const BUILD_DIRS = new Set(['.git', 'deriveddatacache', 'intermediate', 'node_modules', 'saved']);
const READERS = 16;
const PACKAGE_EXT = new Set(['.uasset', '.umap']);
const SOURCE_EXT = new Set(['.fbx', '.glb', '.gltf', '.obj', '.usd', '.usda', '.usdc', '.usdz']);
/** Mounts that never name content a pack has to bring along. */
const BUILT_IN_MOUNTS = new Set(['config', 'engine', 'game', 'memory', 'script', 'temp']);

export const isPackage = (file) => PACKAGE_EXT.has(extname(file).toLowerCase());
export const isSourceModel = (file) => SOURCE_EXT.has(extname(file).toLowerCase());

/** Case-folded form of a path, for comparing Windows paths. */
export const fold = (path) => path.replaceAll('\\', '/').toLowerCase();

/** True when `child` is `parent` or inside it. */
export function isWithin(child, parent) {
  const c = fold(child);
  const p = fold(parent).replace(/\/$/, '');
  return c === p || c.startsWith(`${p}/`);
}

/**
 * Files under `root`, shallowest first so a truncated walk still sees the project and
 * plugin descriptors. Links are not followed. `root` may itself be a file. Build folders
 * are left out only beside a `.uproject` or `.uplugin`: a content folder may well be
 * called Saved or Intermediate, and a plan must count every file its copy would write.
 */
export function walk(root, { maxFiles = 40_000 } = {}) {
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch {
    return { exists: false, isFile: false, files: [], truncated: false };
  }
  if (rootStat.isFile()) return { exists: true, isFile: true, files: [root], truncated: false };
  const files = [];
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    let entries;
    try {
      entries = readdirSync(queue[i], { withFileTypes: true });
    } catch {
      continue;
    }
    const isProject = entries.some((e) => e.isFile() && /\.uproject$/i.test(e.name));
    const isPlugin = entries.some((e) => e.isFile() && /\.uplugin$/i.test(e.name));
    for (const entry of entries) {
      const path = join(queue[i], entry.name);
      if (entry.isDirectory()) {
        const name = entry.name.toLowerCase();
        const built =
          (isProject || isPlugin) && (BUILD_DIRS.has(name) || (isProject && name === 'binaries'));
        if (!built) queue.push(path);
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) {
          return { exists: true, isFile: false, files, truncated: true };
        }
        files.push(path);
      }
    }
  }
  return { exists: true, isFile: false, files, truncated: false };
}

const depth = (path) => fold(path).split('/').length;

function shallowest(files) {
  if (files.length === 0) return [];
  const min = Math.min(...files.map(depth));
  return files.filter((f) => depth(f) === min);
}

/**
 * `project` (has a .uproject), `plugin` (has a .uplugin), `content` (loose packages),
 * `source` (interchange models only) or `other`.
 */
export function classify(files) {
  const projects = shallowest(files.filter((f) => /\.uproject$/i.test(f)));
  if (projects.length > 0) return { kind: 'project', descriptors: projects };
  const plugins = shallowest(files.filter((f) => /\.uplugin$/i.test(f)));
  if (plugins.length > 0) return { kind: 'plugin', descriptors: plugins };
  if (files.some(isPackage)) return { kind: 'content', descriptors: [] };
  if (files.some(isSourceModel)) return { kind: 'source', descriptors: [] };
  return { kind: 'other', descriptors: [] };
}

/** Up to `max` items spread evenly through the list. */
export function sample(items, max) {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]);
}

/**
 * Read package headers, stopping at `maxHeaders` files or after `budgetMs`. Several are
 * read at once: one at a time, opening a file on a spinning library disk costs tens to
 * hundreds of milliseconds.
 */
export async function readHeaders(files, { maxHeaders, budgetMs }) {
  const chosen = sample(files.filter(isPackage), maxHeaders);
  const deadline = Date.now() + budgetMs;
  const read = new Array(chosen.length);
  let next = 0;
  async function reader() {
    const buffer = Buffer.allocUnsafe(HEADER_BYTES);
    while (next < chosen.length && Date.now() <= deadline) {
      const i = next++;
      read[i] = await readPackageHeader(chosen[i], buffer);
    }
  }
  await Promise.all(Array.from({ length: Math.min(READERS, chosen.length) }, reader));
  // Listed order, not completion order, so the same folder always gives the same answer.
  const headers = new Map();
  const unreadable = [];
  for (let i = 0; i < next; i++) {
    if (read[i]) headers.set(chosen[i], read[i]);
    else unreadable.push(chosen[i]);
  }
  return { headers, attempted: next, unreadable };
}

export const compareVersions = (a, b) => a.major - b.major || a.minor - b.minor;
export const versionLabel = (v) => (v ? `${v.major}.${v.minor}` : null);

/** `"5.9"`, `"UE_5.9"` or `"5.9.0-123"` → {major, minor}; null for a source-build GUID. */
export function parseVersion(text) {
  const m = /^(?:UE_?)?(\d{1,2})\.(\d{1,2})(?:[.-]|$)/i.exec(String(text ?? '').trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

export function versionRange(headers) {
  let min = null;
  let max = null;
  for (const { engine } of headers) {
    if (!engine) continue;
    if (!min || compareVersions(engine, min) < 0) min = engine;
    if (!max || compareVersions(engine, max) > 0) max = engine;
  }
  return { min, max };
}

/**
 * Unreal stores a name that ends in `_<number>` as the text before it plus the number, so
 * the package `Camera_12` is written `Camera` in a name table, its own included. Returns
 * that stored text, or null for a name with no such ending.
 */
export function numberedBase(name) {
  const match = /^(.*[^/])_(?:0|[1-9]\d*)$/.exec(name);
  return match ? match[1] : null;
}

/** Where one file says it lives, as the pair (folder or file on disk, path in the mount). */
export function placement(file, header) {
  const disk = file.split(/[\\/]/);
  disk[disk.length - 1] = basename(file, extname(file));
  const stem = disk.at(-1).toLowerCase();
  const stored = numberedBase(stem);
  let best = null;
  for (const path of header.packages) {
    const parts = path.slice(1).split('/');
    const last = parts.at(-1).toLowerCase();
    if (parts.length < 2 || (last !== stem && last !== stored)) continue;
    if (/^(script|engine)$/i.test(parts[0])) continue;
    // The file's own name as it is on disk: the stored form may have lost its number.
    const inMount = [...parts.slice(1, -1), disk.at(-1)];
    let matched = 0;
    while (
      matched < inMount.length &&
      matched < disk.length - 1 &&
      disk[disk.length - 1 - matched].toLowerCase() ===
        inMount[inMount.length - 1 - matched].toLowerCase()
    ) {
      matched++;
    }
    const isGame = parts[0].toLowerCase() === 'game';
    const exact = last === stem;
    const better =
      !best ||
      matched > best.matched ||
      (matched === best.matched && isGame && !best.isGame) ||
      (matched === best.matched && isGame === best.isGame && exact && !best.exact);
    if (better) best = { mount: parts[0], inMount, matched, isGame, exact };
  }
  if (!best) return null;
  const { mount, inMount, matched } = best;
  const above = disk.slice(0, disk.length - matched).join(sep);
  if (matched < inMount.length) {
    // The folder holding the matched tail was renamed, or stands deeper than it looks.
    return {
      mount,
      source: above,
      target: inMount.slice(0, inMount.length - matched).join('/'),
      isFile: false,
      mountDir: null,
    };
  }
  if (matched === 1)
    return { mount, source: file, target: inMount[0], isFile: true, mountDir: above };
  return {
    mount,
    source: join(above, disk[disk.length - matched]),
    target: inMount[0],
    isFile: false,
    mountDir: above,
  };
}

/**
 * Group files by the root they belong to. `roots` are what to copy, biggest first;
 * `strays` are the odd files out when one mapping covers nearly everything.
 */
export function contentRoots(headers) {
  const byKey = new Map();
  for (const [file, header] of headers) {
    const p = placement(file, header);
    if (!p) continue;
    const key = `${p.mount}\u0000${p.target}\u0000${fold(p.source)}`.toLowerCase();
    const root = byKey.get(key) ?? { ...p, files: 0, headers: [] };
    root.files++;
    root.headers.push(header);
    byKey.set(key, root);
  }
  // A root nested in another with the same relative position adds nothing to copy.
  const sorted = [...byKey.values()].sort((a, b) => depth(a.source) - depth(b.source));
  const merged = [];
  for (const root of sorted) {
    const parent = merged.find((m) => {
      if (m.isFile || m.mount !== root.mount || !isWithin(root.source, m.source)) return false;
      const rest = fold(root.source).slice(fold(m.source).length);
      const expected = `${m.target}${rest}`.toLowerCase();
      return root.isFile
        ? expected.replace(/\.[^./]+$/, '') === root.target.toLowerCase()
        : expected === root.target.toLowerCase();
    });
    if (parent) {
      parent.files += root.files;
      parent.headers.push(...root.headers);
    } else {
      merged.push(root);
    }
  }
  merged.sort((a, b) => b.files - a.files);
  const mapped = merged.reduce((n, r) => n + r.files, 0);
  const dominant = merged.length > 0 && merged[0].files >= mapped * 0.9;
  const roots = [];
  const strays = [];
  for (const root of merged) {
    const few = dominant && root !== merged[0] && root.files < mapped * 0.02;
    // One folder cannot stand at two places: the larger group of its files decides, as
    // the folder's place on disk does for the engine.
    const taken = roots.some((r) => fold(r.source) === fold(root.source));
    (few || taken ? strays : roots).push(root);
  }
  return { roots, strays, mapped };
}

/**
 * Whether the folder `dir` holds the package `name`, under that name or under a numbered
 * one that Unreal stores as `name`. `listing` caches folder listings between calls.
 */
export function holdsPackage(dir, name, listing) {
  let stored = listing.get(dir);
  if (!stored) {
    stored = new Set();
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Not a folder that exists: it holds nothing.
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isPackage(entry.name)) continue;
      const stem = basename(entry.name, extname(entry.name)).toLowerCase();
      stored.add(stem);
      const base = numberedBase(stem);
      if (base) stored.add(base);
    }
    listing.set(dir, stored);
  }
  return stored.has(name.toLowerCase());
}

/** Every package path the headers mention, with how many files mention it. */
export function references(headers) {
  const game = new Map();
  const mounts = new Map();
  for (const { packages } of headers.values()) {
    const seen = new Set();
    for (const path of packages) {
      const slash = path.indexOf('/', 1);
      const mount = path.slice(1, slash);
      if (mount.toLowerCase() === 'game') {
        const rest = path.slice(slash + 1);
        const key = rest.toLowerCase();
        const entry = game.get(key) ?? { rest, count: 0 };
        entry.count++;
        game.set(key, entry);
      } else if (!BUILT_IN_MOUNTS.has(mount.toLowerCase()) && !seen.has(mount)) {
        seen.add(mount);
        mounts.set(mount, (mounts.get(mount) ?? 0) + 1);
      }
    }
  }
  return { game: [...game.values()], mounts };
}

/** Names of the plugins (their .uplugin stem, lower case) under a Plugins folder. */
export function pluginNames(pluginsDir) {
  const names = new Set();
  const queue = [[pluginsDir, 0]];
  for (let i = 0; i < queue.length; i++) {
    const [dir, level] = queue[i];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const descriptor = entries.find((e) => e.isFile() && /\.uplugin$/i.test(e.name));
    if (descriptor) {
      names.add(descriptor.name.slice(0, -'.uplugin'.length).toLowerCase());
      continue;
    }
    if (level >= 5) continue;
    for (const e of entries) if (e.isDirectory()) queue.push([join(dir, e.name), level + 1]);
  }
  return names;
}
