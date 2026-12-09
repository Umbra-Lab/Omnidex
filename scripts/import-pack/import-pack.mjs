#!/usr/bin/env node
/**
 * Carry out an import plan: copy an owned pack into an Unreal project, exactly as the
 * Oracle's plan_import laid it out, and leave a receipt that can undo it.
 *
 *   node scripts/import-pack/import-pack.mjs --id <asset id> --project <.uproject>
 *   node scripts/import-pack/import-pack.mjs --id .. --project .. --apply --plan <digest>
 *   node scripts/import-pack/import-pack.mjs --undo <receipt.json>
 *
 * Without --apply it only prints the plan and its digest. --apply needs that digest, so
 * what is copied is what was read, and it needs every warning in the plan named in
 * --accept. A blocked plan is never applied.
 *
 * What it will not do: overwrite a file, write into the library, copy while the editor
 * has the project open, or leave half an import behind. A copy that fails is rolled
 * back. It does not run the editor steps (fix up redirectors, resave); it prints them.
 *
 * Reads the same settings as the Oracle: ORACLE_DB, ORACLE_EXCLUDE, ORACLE_ENGINE_ROOT.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statfsSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { assetToolOptions, createAssetTools } from '../oracle-mcp/asset-tools.mjs';
import { isWithin, walk } from '../oracle-mcp/pack-layout.mjs';

const VERSION = 1;
/** Copy tools keep a file's modified time; FAT rounds it to two seconds. */
const SAME_TIME_MS = 2_000;
const MAX_FILES = 60_000;

/** Stops the run with a message and an exit code, without a stack trace. */
class Refusal extends Error {
  constructor(message, code = 2) {
    super(message);
    this.exitCode = code;
  }
}

/**
 * What a reader must have seen to apply the plan: any change gives another digest.
 * `totals` is what the copy would move (files, bytes, identical files skipped).
 */
export function planDigest(plan, scope, totals) {
  const seen = {
    id: plan.id,
    project: plan.project.file,
    scope,
    status: plan.status,
    operations: plan.operations,
    conflicts: plan.conflicts,
    missing: plan.missing,
    totals,
  };
  return createHash('sha256').update(JSON.stringify(seen)).digest('hex').slice(0, 16);
}

/** Command lines of running Unreal editors, or null when they cannot be listed. */
function editorCommandLines() {
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync(
            'powershell',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              "Get-CimInstance Win32_Process -Filter \"Name like 'UnrealEditor%'\" | ForEach-Object { 'UE ' + $_.CommandLine }",
            ],
            { encoding: 'utf8', timeout: 30_000, windowsHide: true },
          )
        : execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 30_000 })
            .split('\n')
            .filter((line) => /UnrealEditor/.test(line))
            .map((line) => `UE ${line}`)
            .join('\n');
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('UE'));
  } catch {
    return null;
  }
}

/**
 * The editor process that may have the project open, or null. An editor launched with
 * no project on its command line, or one whose command line cannot be read, could have
 * any project open, so it counts.
 */
export function editorBlocking(lines, projectFile) {
  const name = basename(projectFile).toLowerCase();
  const names = /\.uproject\b/i;
  return (
    lines.find((line) => {
      const text = line.toLowerCase();
      return text.includes(name) || !names.test(text);
    }) ?? null
  );
}

/** Refuse when an editor may have the project open: it holds assets in memory. */
function requireEditorClosed(projectFile, assured) {
  if (assured) return 'not checked: --editor-is-closed was given';
  const lines = editorCommandLines();
  if (lines === null) {
    throw new Refusal(
      'Could not list running programs to check that the editor is closed. Close it, then pass --editor-is-closed.',
    );
  }
  if (editorBlocking(lines, projectFile)) {
    throw new Refusal(
      `An Unreal editor that may have ${basename(projectFile)} open is running. Close it first.`,
    );
  }
  return `checked: ${lines.length} editor process(es) running, none with this project`;
}

const sameFile = (a, b) => a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) <= SAME_TIME_MS;

/**
 * Where a path really is, following any link or junction among the folders that already
 * exist above it. A folder inside the project can be a junction to somewhere else.
 */
function realPlace(path) {
  let at = resolve(path);
  const below = [];
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) break;
    below.unshift(basename(at));
    at = up;
  }
  // A scan location on a drive that is not attached has no real place to resolve.
  if (!existsSync(at)) return resolve(path);
  return join(realpathSync.native(at), ...below);
}

/** Refuse a destination that is, or resolves to, a place outside the project or in the library. */
function requireInsideProject(path, projectDir, locations) {
  const real = realPlace(path);
  if (!isWithin(path, projectDir) || !isWithin(real, realPlace(projectDir))) {
    throw new Refusal(`${path} is not inside the project ${projectDir} (it resolves to ${real}).`);
  }
  if (locations.some((root) => isWithin(path, root) || isWithin(real, realPlace(root)))) {
    throw new Refusal(`${path} is inside the library. The library is never written to.`);
  }
}

/** Every file the plan's operations would write, checked against what is there now. */
function listCopies(plan, locations) {
  const copies = [];
  let skipped = 0;
  const projectDir = dirname(plan.project.file);
  for (const op of plan.operations) {
    if (resolve(op.to) === resolve(projectDir)) {
      throw new Refusal(`${op.to} is the project folder itself.`);
    }
    requireInsideProject(op.to, projectDir, locations);
    const found = walk(op.from, { maxFiles: MAX_FILES });
    if (!found.exists) throw new Refusal(`Not on disk any more: ${op.from}`);
    if (found.truncated || found.files.length !== op.files) {
      throw new Refusal(
        `${op.from} holds ${found.truncated ? 'more than ' : ''}${found.files.length} files now; the plan counted ${op.files}. Plan again.`,
      );
    }
    for (const from of found.files) {
      const to = found.isFile ? op.to : join(op.to, relative(op.from, from));
      if (!isWithin(to, op.to)) throw new Refusal(`${to} falls outside ${op.to}.`);
      requireInsideProject(dirname(to), projectDir, locations);
      const source = statSync(from);
      if (existsSync(to)) {
        if (!sameFile(source, statSync(to))) {
          throw new Refusal(`${to} exists and differs from the pack's file. Nothing was copied.`);
        }
        skipped++;
        continue;
      }
      copies.push({ from, to, size: source.size, mtimeMs: source.mtimeMs });
    }
  }
  const bytes = copies.reduce((sum, copy) => sum + copy.size, 0);
  return { copies, skipped, bytes };
}

function requireSpace(target, bytes, reserveGb) {
  let at = target;
  while (!existsSync(at)) at = dirname(at);
  const disk = statfsSync(at);
  const free = Number(disk.bavail) * Number(disk.bsize);
  const reserve = reserveGb * 2 ** 30;
  if (free - bytes < reserve) {
    throw new Refusal(
      `Not enough room: the copy needs ${(bytes / 2 ** 30).toFixed(2)} GB and would leave less than ${reserveGb} GB free (now ${(free / 2 ** 30).toFixed(2)} GB).`,
    );
  }
  return free;
}

/** Remove what a run wrote: its files, then the folders it made, deepest first. */
function removeWritten(files, folders) {
  const left = [];
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') left.push(file);
    }
  }
  for (const folder of [...folders].reverse()) {
    try {
      rmdirSync(folder);
    } catch {
      // Not empty or already gone: it stays.
    }
  }
  return left;
}

function saveReceipt(path, receipt) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.part`, `${JSON.stringify(receipt, null, 1)}\n`);
  // A rename replaces the file in one step: a receipt is the old state or the new one.
  renameSync(`${path}.part`, path);
}

export async function copyAll(copies, receiptPath, receipt, limitBytes) {
  // The folders the copy has to make, parents first, worked out before the first write:
  // the receipt goes down first, so a run that dies can still be undone from it.
  const madeFolders = [];
  const noted = new Set();
  const note = (folder) => {
    if (noted.has(folder) || existsSync(folder)) return;
    note(dirname(folder));
    noted.add(folder);
    madeFolders.push(folder);
  };
  for (const copy of copies) note(dirname(copy.to));
  const written = [];
  receipt.folders = madeFolders;
  saveReceipt(receiptPath, receipt);
  try {
    for (const copy of copies) {
      if (process.memoryUsage.rss() > limitBytes) {
        throw new Error(`memory passed ${Math.round(limitBytes / 2 ** 20)} MB`);
      }
      mkdirSync(dirname(copy.to), { recursive: true });
      written.push(copy.to);
      // COPYFILE_EXCL: a file that appeared since the check is an error, never replaced.
      await copyFile(copy.from, copy.to, constants.COPYFILE_EXCL);
      utimesSync(copy.to, new Date(), new Date(copy.mtimeMs));
      if (statSync(copy.to).size !== copy.size)
        throw new Error(`${copy.to} is not the size of its source`);
    }
  } catch (error) {
    // A file that was there before this run was never added to `written`... except the
    // one whose exclusive copy failed because it exists: that one is not ours to remove.
    if (error.code === 'EEXIST') written.pop();
    const left = removeWritten(written, madeFolders);
    receipt.state = 'rolled-back';
    receipt.error = String(error.message ?? error);
    receipt.leftBehind = left;
    saveReceipt(receiptPath, receipt);
    throw new Refusal(
      `Copy failed and was rolled back: ${receipt.error}${left.length ? ` (${left.length} file(s) could not be removed; see the receipt)` : ''}`,
      1,
    );
  }
  receipt.state = 'complete';
  receipt.finished = new Date().toISOString();
  saveReceipt(receiptPath, receipt);
}

export function undo(receiptPath) {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    throw new Refusal(`Could not read the receipt ${receiptPath}: ${error.message}`);
  }
  if (receipt.tool !== 'omnidex-import-pack' || !Array.isArray(receipt.files)) {
    throw new Refusal(`${receiptPath} is not an import receipt.`);
  }
  if (receipt.state === 'undone' || receipt.state === 'rolled-back') {
    return { removed: 0, kept: [], state: receipt.state };
  }
  // A receipt is a file anyone can write, so it is not trusted to point anywhere: every
  // path it names must lie in the Content or Plugins folder of a project that exists.
  const projectFile = receipt.plan?.project?.file;
  if (
    typeof projectFile !== 'string' ||
    !/\.uproject$/i.test(projectFile) ||
    !existsSync(projectFile)
  ) {
    throw new Refusal(`${receiptPath} names no project that exists.`);
  }
  const projectDir = dirname(projectFile);
  const roots = ['Content', 'Plugins'].map((folder) => join(projectDir, folder));
  const ours = (path) =>
    typeof path === 'string' &&
    roots.some((root) => isWithin(path, root)) &&
    isWithin(realPlace(path), realPlace(projectDir));
  // A folder may be Content or Plugins itself, made by the run; a file never is.
  const isRoot = (path) => roots.some((root) => resolve(path) === resolve(root));
  const folders = Array.isArray(receipt.folders) ? receipt.folders : [];
  const stray =
    receipt.files.map((file) => file?.to).find((path) => !ours(path) || isRoot(path)) ??
    folders.find((path) => !ours(path));
  if (stray !== undefined || receipt.files.some((f) => !(f.size >= 0) || !(f.mtimeMs >= 0))) {
    throw new Refusal(
      `${receiptPath} names a path outside ${projectDir}'s Content and Plugins folders${stray ? ` (${stray})` : ''}. Nothing was removed.`,
    );
  }
  const started = Date.parse(receipt.started);
  const removable = [];
  const kept = [];
  for (const file of receipt.files) {
    if (!existsSync(file.to)) continue;
    const now = statSync(file.to);
    // Ours when it still matches what was copied. After a run that died, also a partial
    // file: no larger than its source and written after the run began.
    const intact = sameFile(now, file);
    const partial =
      receipt.state === 'started' && now.size <= file.size && now.mtimeMs >= started - SAME_TIME_MS;
    if (intact || partial) removable.push(file.to);
    else kept.push(file.to);
  }
  const left = removeWritten(removable, folders);
  receipt.state = 'undone';
  receipt.undone = new Date().toISOString();
  receipt.keptOnUndo = [...kept, ...left];
  saveReceipt(receiptPath, receipt);
  return { removed: removable.length - left.length, kept: receipt.keptOnUndo, state: 'undone' };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      id: { type: 'string' },
      project: { type: 'string' },
      scope: { type: 'string', default: 'indexed' },
      apply: { type: 'boolean', default: false },
      plan: { type: 'string' },
      accept: { type: 'string', default: '' },
      receipt: { type: 'string' },
      undo: { type: 'string' },
      'reserve-gb': { type: 'string', default: '5' },
      'limit-mb': { type: 'string', default: '1024' },
      'editor-is-closed': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const say = (text, data) => console.log(values.json ? JSON.stringify(data) : text);

  if (values.undo) {
    const result = undo(resolve(values.undo));
    say(
      result.state === 'undone'
        ? `Removed ${result.removed} file(s).${result.kept.length ? ` Kept ${result.kept.length} that changed since the import: ${result.kept.slice(0, 5).join('; ')}` : ''}`
        : `Nothing to undo: the receipt is already ${result.state}.`,
      result,
    );
    return;
  }
  if (!values.id || !values.project) {
    throw new Refusal('Give --id <asset id> and --project <.uproject>, or --undo <receipt>.');
  }
  const reserveGb = Number(values['reserve-gb']);
  const limitMb = Number(values['limit-mb']);
  if (!(reserveGb >= 0) || !(limitMb > 0))
    throw new Refusal('--reserve-gb and --limit-mb must be numbers.');

  const dbPath = process.env.ORACLE_DB ?? join(process.env.APPDATA ?? '.', 'omnidex', 'omnidex.db');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let reply;
  let locations;
  try {
    const tools = createAssetTools(db, { search: null, ...assetToolOptions(process.env) });
    reply = await tools.call('plan_import', {
      id: values.id,
      project: values.project,
      scope: values.scope,
    });
    locations = db
      .prepare('SELECT path FROM scan_locations')
      .all()
      .map((row) => row.path)
      .filter((path) => /[\\/]/.test(path));
  } finally {
    db.close();
  }
  if (reply.isError) throw new Refusal(reply.text);
  const plan = reply.structured;
  const warnings = plan.conflicts.filter((c) => c.severity === 'warning');
  // What the copy would move is part of what is read and agreed to. A blocked plan, or
  // one whose files cannot be listed safely, has nothing to list.
  let listing = null;
  let unlistable = null;
  if (plan.status !== 'blocked') {
    try {
      listing = listCopies(plan, locations);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      unlistable = error.message;
    }
  }
  const totals = listing && {
    files: listing.copies.length,
    bytes: listing.bytes,
    skipped: listing.skipped,
  };
  const digest = planDigest(plan, values.scope, totals);

  if (!values.apply) {
    const applicable = plan.status !== 'blocked' && listing && plan.operations.length > 0;
    say(
      [
        reply.text,
        '',
        ...(totals
          ? [
              `Would copy ${totals.files} file(s), ${(totals.bytes / 2 ** 20).toFixed(1)} MB; ${totals.skipped} identical file(s) are already there.`,
            ]
          : []),
        ...(unlistable ? [`Cannot be applied: ${unlistable}`] : []),
        `Plan digest: ${digest}`,
        applicable
          ? `To apply: --apply --plan ${digest}${warnings.length ? ` --accept ${[...new Set(warnings.map((w) => w.code))].join(',')}` : ''}`
          : 'This plan cannot be applied.',
      ].join('\n'),
      { applied: false, applicable: Boolean(applicable), digest, totals, plan },
    );
    return;
  }

  if (plan.status === 'blocked') throw new Refusal(`The plan is blocked:\n${reply.text}`);
  if (unlistable) throw new Refusal(unlistable);
  if (values.plan !== digest) {
    throw new Refusal(
      `The plan is not the one named by --plan (now ${digest}). Read it again without --apply.`,
    );
  }
  const accepted = new Set(
    values.accept
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean),
  );
  const open = warnings.filter((w) => !accepted.has(w.code));
  if (open.length > 0) {
    throw new Refusal(
      `These warnings are not accepted (name each code in --accept):\n${open.map((w) => `  ${w.code}: ${w.message}`).join('\n')}`,
    );
  }
  if (plan.operations.length === 0) throw new Refusal('The plan has nothing to copy.');

  const { copies, skipped, bytes } = listing;
  const editor = requireEditorClosed(plan.project.file, values['editor-is-closed']);
  const projectDir = dirname(plan.project.file);
  requireSpace(projectDir, bytes, reserveGb);

  const stamp = new Date().toISOString();
  const receiptPath = resolve(
    values.receipt ??
      join(
        projectDir,
        'Saved',
        'OmnidexImports',
        `${stamp.replaceAll(/[:.]/g, '-')}-asset-${plan.id}.json`,
      ),
  );
  if (existsSync(receiptPath)) throw new Refusal(`A receipt already exists at ${receiptPath}.`);
  if (locations.some((root) => isWithin(realPlace(receiptPath), realPlace(root)))) {
    throw new Refusal(`${receiptPath} is inside the library. The library is never written to.`);
  }
  const receipt = {
    tool: 'omnidex-import-pack',
    version: VERSION,
    state: 'started',
    started: stamp,
    digest,
    scope: values.scope,
    accepted: [...accepted],
    editor,
    plan,
    bytes,
    skipped,
    files: copies,
    folders: [],
  };
  await copyAll(copies, receiptPath, receipt, limitMb * 2 ** 20);
  say(
    [
      `Copied ${copies.length} file(s), ${(bytes / 2 ** 20).toFixed(1)} MB${skipped ? `; ${skipped} identical file(s) were already there` : ''}.`,
      `Receipt: ${receiptPath}`,
      `To undo: node ${relative(process.cwd(), process.argv[1])} --undo "${receiptPath}"`,
      'Still to do in the editor:',
      ...plan.steps
        .filter((step) => !/^(Copy |Close the editor)/.test(step))
        .map((s) => `  - ${s}`),
    ].join('\n'),
    { applied: true, digest, receipt: receiptPath, copied: copies.length, skipped, bytes },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Refusal ? error.message : error);
    process.exit(error.exitCode ?? 1);
  });
}
