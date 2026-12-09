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
 * What it will not do: overwrite a file, write into the library, write through a link
 * that leaves the project, copy while the editor has the project open, or leave half an
 * import behind. A copy that fails is rolled back. It does not run the editor steps (fix
 * up redirectors, resave); it prints them.
 *
 * Reads the same settings as the Oracle: ORACLE_DB, ORACLE_EXCLUDE, ORACLE_ENGINE_ROOT.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  constants,
  existsSync,
  lstatSync,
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
 * `totals` is what the copy would move, with a fingerprint of every source file's size
 * and date.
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
              // UTF-8 out, or a project name outside the console code page arrives mangled.
              '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
                "Get-CimInstance Win32_Process -Filter \"Name like 'UnrealEditor%' or Name like 'UE4Editor%'\" | " +
                "ForEach-Object { 'UE ' + $_.CommandLine }",
            ],
            { encoding: 'utf8', timeout: 30_000, windowsHide: true },
          )
        : execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 30_000 })
            .split('\n')
            .filter((line) => /UnrealEditor|UE4Editor/.test(line))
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

/** What is at a path, without following a link there; null when nothing is. */
const present = (path) => lstatSync(path, { throwIfNoEntry: false }) ?? null;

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

/** Refuse a place that is, or resolves to, somewhere outside the project or in the library. */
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
  const fingerprint = createHash('sha256');
  const checkedFolders = new Set();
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
      const folder = dirname(to);
      if (!checkedFolders.has(folder)) {
        requireInsideProject(folder, projectDir, locations);
        const there = present(folder);
        if (there && !there.isDirectory()) {
          throw new Refusal(`${folder} exists and is not a folder. Nothing was copied.`);
        }
        checkedFolders.add(folder);
      }
      const source = statSync(from);
      fingerprint.update(`${from}\n${source.size}\n${Math.round(source.mtimeMs)}\n`);
      // A link at the destination, even one that points nowhere, would carry the write
      // to wherever it leads.
      const there = present(to);
      if (there) {
        if (!there.isFile() || !sameFile(source, there)) {
          throw new Refusal(
            `${to} exists and is ${there.isFile() ? "different from the pack's file" : 'not a plain file'}. Nothing was copied.`,
          );
        }
        skipped++;
        continue;
      }
      copies.push({ from, to, size: source.size, mtimeMs: source.mtimeMs });
    }
  }
  const bytes = copies.reduce((sum, copy) => sum + copy.size, 0);
  return { copies, skipped, bytes, fingerprint: fingerprint.digest('hex').slice(0, 16) };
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
  const part = `${path}.part`;
  try {
    writeFileSync(part, `${JSON.stringify(receipt, null, 1)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Refusal(`${part} is in the way and is not this run's. Move it or pass --receipt.`);
  }
  // A rename replaces the file in one step: a receipt is the old state or the new one.
  renameSync(part, path);
}

const journalOf = (receiptPath) => `${receiptPath}.journal`;

/**
 * Copy the files, journalling each one before and after. The receipt lists what the run
 * means to copy; the journal says what it actually began and finished, so a run that
 * dies can be undone without touching a file it never reached.
 */
export async function copyAll(copies, receiptPath, receipt, limitBytes) {
  // The folders the copy has to make, parents first, worked out before the first write.
  const madeFolders = [];
  const noted = new Set();
  const note = (folder) => {
    if (noted.has(folder) || existsSync(folder)) return;
    note(dirname(folder));
    noted.add(folder);
    madeFolders.push(folder);
  };
  for (const copy of copies) note(dirname(copy.to));
  receipt.files = copies;
  receipt.folders = madeFolders;
  saveReceipt(receiptPath, receipt);
  const journal = journalOf(receiptPath);
  try {
    writeFileSync(journal, '', { flag: 'wx' });
  } catch {
    throw new Refusal(`${journal} is in the way and is not this run's.`);
  }

  const written = [];
  try {
    for (const [index, copy] of copies.entries()) {
      if (process.memoryUsage.rss() > limitBytes) {
        throw new Error(`memory passed ${Math.round(limitBytes / 2 ** 20)} MB`);
      }
      mkdirSync(dirname(copy.to), { recursive: true });
      if (present(copy.to)) throw new Error(`${copy.to} appeared after it was checked`);
      appendFileSync(journal, `b ${index}\n`);
      try {
        // Exclusive: a file that appears in this instant is an error, never replaced.
        await copyFile(copy.from, copy.to, constants.COPYFILE_EXCL);
      } catch (error) {
        // Whatever is there after any other failure, whole or partial, this run made.
        if (error.code !== 'EEXIST') written.push(copy.to);
        throw error;
      }
      written.push(copy.to);
      utimesSync(copy.to, new Date(), new Date(copy.mtimeMs));
      if (statSync(copy.to).size !== copy.size) {
        throw new Error(`${copy.to} is not the size of its source`);
      }
      appendFileSync(journal, `d ${index}\n`);
    }
  } catch (error) {
    const left = removeWritten(written, madeFolders);
    receipt.state = 'rolled-back';
    receipt.error = String(error.message ?? error);
    receipt.leftBehind = left;
    saveReceipt(receiptPath, receipt);
    // With nothing left behind the journal has no more to say.
    if (left.length === 0) removeWritten([journal], []);
    throw new Refusal(
      `Copy failed and was rolled back: ${receipt.error}${left.length ? ` (${left.length} file(s) could not be removed; run --undo on the receipt)` : ''}`,
      1,
    );
  }
  receipt.state = 'complete';
  receipt.finished = new Date().toISOString();
  saveReceipt(receiptPath, receipt);
  removeWritten([journal], []);
}

/** Which planned files a receipt's run began and finished, from its journal. */
function readJournal(receiptPath, count) {
  const journal = journalOf(receiptPath);
  const info = present(journal);
  const begun = new Set();
  const done = new Set();
  if (!info?.isFile()) return { begun, done, lastWrite: null };
  for (const line of readFileSync(journal, 'utf8').split('\n')) {
    const match = /^([bd]) (\d+)$/.exec(line);
    const index = match ? Number(match[2]) : -1;
    if (index < 0 || index >= count) continue;
    (match[1] === 'b' ? begun : done).add(index);
  }
  return { begun, done, lastWrite: info.mtimeMs };
}

/**
 * Remove what a receipt's run copied. A receipt is a file anyone can write, so nothing
 * in it is taken on trust: every path must lie in the Content or Plugins folder of a
 * project that exists, and a file is removed only when it still equals its source in the
 * library, or is the one unfinished file of a run that died.
 *
 * @param {(projectFile: string) => void} [check] called before anything is removed
 */
export function undo(receiptPath, check = () => {}) {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    throw new Refusal(`Could not read the receipt ${receiptPath}: ${error.message}`);
  }
  if (receipt?.tool !== 'omnidex-import-pack' || !Array.isArray(receipt.files)) {
    throw new Refusal(`${receiptPath} is not an import receipt.`);
  }
  const leftBehind = Array.isArray(receipt.leftBehind) ? receipt.leftBehind : [];
  if (receipt.state === 'undone' || (receipt.state === 'rolled-back' && leftBehind.length === 0)) {
    return { removed: 0, kept: [], state: receipt.state };
  }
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
  const strays = [
    ...receipt.files.map((file) => file?.to).filter((path) => !ours(path) || isRoot(path)),
    ...folders.filter((path) => !ours(path)),
  ];
  if (strays.length > 0) {
    throw new Refusal(
      `${receiptPath} names a path outside ${projectDir}'s Content and Plugins folders (${String(strays[0])}). Nothing was removed.`,
    );
  }
  if (receipt.files.some((f) => typeof f.from !== 'string' || isWithin(f.from, projectDir))) {
    throw new Refusal(`${receiptPath} names a source inside the project. Nothing was removed.`);
  }
  check(projectFile);

  // Which files the run wrote whole, and which single one it may have left unfinished.
  const whole = new Set();
  const unfinished = new Set();
  let lastWrite = null;
  if (receipt.state === 'complete') {
    for (const index of receipt.files.keys()) whole.add(index);
  } else {
    const journal = readJournal(receiptPath, receipt.files.length);
    lastWrite = journal.lastWrite;
    for (const index of journal.begun) (journal.done.has(index) ? whole : unfinished).add(index);
    if (receipt.state === 'rolled-back') {
      const left = new Set(leftBehind.map((path) => resolve(String(path))));
      for (const set of [whole, unfinished]) {
        for (const index of set) if (!left.has(resolve(receipt.files[index].to))) set.delete(index);
      }
    }
  }
  const removable = [];
  const kept = [];
  for (const index of [...whole, ...unfinished].sort((a, b) => a - b)) {
    const file = receipt.files[index];
    const now = present(file.to);
    if (!now) continue;
    const source = statSync(file.from, { throwIfNoEntry: false });
    // The source in the library is the measure, not the numbers in the receipt. Without
    // it (a drive not attached) nothing can be told apart, so the file stays.
    const intact = now.isFile() && source?.isFile() && sameFile(now, source);
    // An unfinished copy is no larger than its source and was written after the journal
    // last was: the journal line goes down just before the copy starts.
    const partial =
      unfinished.has(index) &&
      now.isFile() &&
      source?.isFile() &&
      now.size <= source.size &&
      lastWrite !== null &&
      now.mtimeMs >= lastWrite - SAME_TIME_MS;
    if (intact || partial) removable.push(file.to);
    else kept.push(file.to);
  }
  const left = removeWritten(removable, folders);
  receipt.state = 'undone';
  receipt.undone = new Date().toISOString();
  receipt.keptOnUndo = [...kept, ...left];
  saveReceipt(receiptPath, receipt);
  removeWritten([journalOf(receiptPath)], []);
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
    const result = undo(resolve(values.undo), (projectFile) =>
      requireEditorClosed(projectFile, values['editor-is-closed']),
    );
    say(
      result.state === 'undone'
        ? `Removed ${result.removed} file(s).${result.kept.length ? ` Kept ${result.kept.length} that changed since the import or could not be compared with the library: ${result.kept.slice(0, 5).join('; ')}` : ''}`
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
  if (!(reserveGb >= 0) || !(limitMb > 0)) {
    throw new Refusal('--reserve-gb and --limit-mb must be numbers.');
  }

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
    fingerprint: listing.fingerprint,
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
  if (present(receiptPath)) throw new Refusal(`A receipt already exists at ${receiptPath}.`);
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
