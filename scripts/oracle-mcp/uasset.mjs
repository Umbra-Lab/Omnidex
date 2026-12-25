/**
 * Just enough of an Unreal package header for import planning: the engine version the file
 * was saved with, and the package paths in its name table. No native addon, so the Oracle
 * stays a plain Node script, and no full summary parse, whose layout moves between engine
 * versions. Both facts are found by their own shape instead.
 */
import { open } from 'node:fs/promises';

const PACKAGE_TAG = 0x9e2a83c1;
/** The summary and name table sit at the front of a package. */
export const HEADER_BYTES = 256 * 1024;
const MAX_PATH_CHARS = 1024;

// `++UE5+Release-5.4`, `++UE4+Release-4.26`, older `++depot+UE4-Releases+4.8`.
const BRANCH = /\+\+[A-Za-z]{0,24}\+?UE\d[ -~]{0,60}/g;

/**
 * SavedByEngineVersion is written as major, minor, patch (uint16), changelist (uint32) and
 * the branch as a length-prefixed string. The first branch string is the saved-by one.
 */
function savedVersion(buf) {
  for (const match of buf.toString('latin1').matchAll(BRANCH)) {
    const at = match.index;
    if (at < 14) continue;
    const major = buf.readUInt16LE(at - 14);
    const minor = buf.readUInt16LE(at - 12);
    if ((major === 4 || major === 5) && minor < 100) return { major, minor };
  }
  return null;
}

/**
 * Every length-prefixed string that starts with `/`: package paths (`/Game/Pack/Mesh`),
 * object paths and plugin mounts. ANSI strings have a positive length and UTF-16 ones a
 * negative length, both counting the terminating NUL.
 */
function slashStrings(buf) {
  const out = new Set();
  for (let at = buf.indexOf(0x2f, 4); at !== -1; at = buf.indexOf(0x2f, at + 1)) {
    const length = buf.readInt32LE(at - 4);
    if (length > 2 && length <= MAX_PATH_CHARS) {
      const end = at + length - 1;
      if (end < buf.length && buf[end] === 0 && buf.indexOf(0, at) === end) {
        out.add(buf.toString('latin1', at, end));
        at = end;
      }
    } else if (length < -2 && length >= -MAX_PATH_CHARS && buf[at + 1] === 0) {
      const end = at + (-length - 1) * 2;
      if (end + 1 < buf.length && buf.readUInt16LE(end) === 0) {
        out.add(buf.toString('utf16le', at, end));
        at = end;
      }
    }
  }
  return [...out];
}

/** `/Game/A/B.B:C` → `/Game/A/B`. Null when the string is not a package path. */
export function packagePath(value) {
  const colon = value.indexOf(':');
  let path = colon === -1 ? value : value.slice(0, colon);
  const slash = path.lastIndexOf('/');
  const dot = path.indexOf('.', slash);
  if (dot !== -1) path = path.slice(0, dot);
  if (!/^\/[A-Za-z0-9_]+\/[^\\:*?"<>|]*[^\\:*?"<>|/]$/.test(path)) return null;
  // A name is never a way out of the folder it is copied under.
  const parts = path.split('/').slice(1);
  return parts.some((part) => part === '' || /^\.+$/.test(part)) ? null : path;
}

/**
 * Read one `.uasset`/`.umap`. Returns null for a file that cannot be read or is not an
 * Unreal package (an unfetched LFS pointer, a truncated download).
 *
 * @param {Buffer} [buffer] scratch space of HEADER_BYTES, reusable between calls
 * @returns {Promise<{engine: {major: number, minor: number} | null, packages: string[]} | null>}
 */
export async function readPackageHeader(file, buffer = Buffer.allocUnsafe(HEADER_BYTES)) {
  let length;
  try {
    const handle = await open(file, 'r');
    try {
      ({ bytesRead: length } = await handle.read(buffer, 0, HEADER_BYTES, 0));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  const buf = buffer.subarray(0, length);
  if (length < 32 || buf.readUInt32LE(0) !== PACKAGE_TAG) return null;
  const packages = new Set();
  for (const value of slashStrings(buf)) {
    const path = packagePath(value);
    if (path) packages.add(path);
  }
  return { engine: savedVersion(buf), packages: [...packages] };
}
