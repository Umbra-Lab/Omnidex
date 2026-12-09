#!/usr/bin/env node
/**
 * Omnidex Oracle: the library's MCP server. Read-only search over transcripts, lessons,
 * owned assets, Unity projects and mirrored docs, plus import planning for asset packs.
 *
 * Zero dependencies: node:sqlite (Node >= 24) plus newline-delimited JSON-RPC over stdio,
 * which is the MCP stdio transport. It speaks the stateless 2026-07-28 protocol
 * (`server/discover`, per-request `_meta`) and the older `initialize` handshake.
 * Register with Claude Code:
 *
 *   claude mcp add omnidex-oracle -- node <repo>/scripts/oracle-mcp/server.mjs
 *
 * DB resolution: ORACLE_DB env var, else %APPDATA%/omnidex/omnidex.db. The DB is opened
 * read-only; the running app and this server share it safely under WAL (asserted below).
 *
 * Docs tools (docs_*) read the vendor docs mirror: ORACLE_DOCS_DB, else docs-mirror/docs.db
 * next to the library DB. See docs-tools.mjs and scripts/docs-mirror/.
 *
 * Asset tools: ORACLE_EXCLUDE lists `;`-separated substrings; assets whose path or scan
 * location matches one are never offered (default `telegram`; empty to offer everything).
 * ORACLE_ENGINE_ROOT is the folder holding the `UE_x.y` installs.
 */
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { assetTools, createAssetTools } from './asset-tools.mjs';
import { courseArcTool, createCourseArc } from './course-arc.mjs';
import { callDocsTool, docsToolNames, docsTools } from './docs-tools.mjs';
import { createSearch } from './search.mjs';
import { createUnityTools, unityTools } from './unity-tools.mjs';

/** Stateless revisions, named on every request in `_meta`. */
const MODERN_VERSIONS = ['2026-07-28'];
/** Revisions negotiated once through `initialize`, newest first. */
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'];
const SERVER_INFO = { name: 'omnidex-oracle', title: 'Omnidex Oracle', version: '0.2.0' };
const INSTRUCTIONS =
  'Read-only access to one Omnidex library. For assets: search_assets finds owned packs, ' +
  'get_pack describes one, plan_import says how to bring it into an Unreal project. ' +
  'For courses: search_lessons, then search_transcripts and get_context; get_course_arc ' +
  'lays out one section in teaching order.';
const LIST_TTL_MS = 5 * 60 * 1000;

const dbPath = process.env.ORACLE_DB ?? join(process.env.APPDATA ?? '.', 'omnidex', 'omnidex.db');
const db = new DatabaseSync(dbPath, { readOnly: true });
const docsDbPath = process.env.ORACLE_DOCS_DB ?? join(dirname(dbPath), 'docs-mirror', 'docs.db');

const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
if (journalMode !== 'wal') {
  // stderr is out-of-band for MCP stdio; stdout stays protocol-only.
  console.error(
    `omnidex-oracle: DB journal_mode=${journalMode}; long reads may block the app's writes`,
  );
}

function stamp(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// Make % and _ literal inside LIKE filters (paired with ESCAPE '\' in the SQL).
function likeEscape(s) {
  return s.replaceAll(/[\\%_]/g, (c) => `\\${c}`);
}

function asFinite(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Non-numeric limits fall back to the default; the rest truncate and clamp to 1..max.
function clampLimit(value, fallback, max) {
  // null, '' and booleans mean "not given" (Number() would make them 0 or 1).
  if (value == null || value === '' || typeof value === 'boolean') value = fallback;
  return Math.max(1, Math.min(Math.trunc(asFinite(value, fallback)), max));
}

// Cues key on the subtitle file; the video is the same path minus the sub extension
// (`lesson.mp4.srt`, `lesson.srt`, and `lesson.en_US.vtt` conventions all exist).
function videoHint(subPath) {
  return subPath.replace(/(\.[a-z]{2}(_[A-Z]{2})?)?\.(srt|vtt)$/i, '');
}

// Was a full scan of the corpus per call (~1.1 s at 4.6M cues) when file_id was an
// UNINDEXED FTS5 column. transcript_cues is indexed on (file_id, start_ms).
const contextStmt = db.prepare(`
  SELECT text, start_ms FROM transcript_cues
  WHERE file_id = ? AND start_ms BETWEEN ? AND ?
  ORDER BY start_ms
`);
/**
 * Lesson-title search — the index transcripts cannot replace.
 *
 * Instructors do not say their own lesson titles out loud, so a cue search for
 * "outline effect theory" returns nothing while a whole 16-lesson module by
 * that name sits in the library. Titles are also complete: they exist for every
 * video, including the ~1% with no transcript and anything added before ASR
 * catches up. Transcripts and titles fail in opposite directions, which is
 * exactly why both are worth having.
 *
 * Terms are ANDed as substrings against the path, so "niagara ribbon" matches a
 * lesson whose folder says Niagara and whose filename says ribbon.
 */
// SQLite lower()/LIKE fold ASCII only, so a registered `fold` (NFC + JS toLowerCase) makes
// non-ASCII titles match case-insensitively. Tradeoff: a JS call per candidate row, which is
// fine for a few thousand lesson paths. One LIKE per term, so LIMIT applies after all terms.
db.function('fold', { deterministic: true }, (v) =>
  typeof v === 'string' ? v.normalize('NFC').toLowerCase() : v,
);
const lessonsStmts = new Map();
function lessonsStmtFor(n) {
  let stmt = lessonsStmts.get(n);
  if (!stmt) {
    const likes = Array.from({ length: n }, () => "AND fold(c.rel_path) LIKE ? ESCAPE '\\'").join(
      ' ',
    );
    stmt = db.prepare(`
  SELECT c.rel_path, c.abs_path, c.duration_seconds, c.chapter,
         COALESCE(a.display_title, a.name) AS course
  FROM course_files c
  JOIN assets a ON a.id = c.asset_id
  WHERE c.kind = 'video' ${likes}
  -- The rtrim keeps the folder part of rel_path, so a chapter's subfolders
  -- (Videos/, Exercises/) stay together as they do in the Learn list.
  ORDER BY a.name, c.chapter, rtrim(c.rel_path, replace(c.rel_path, '/', '')),
           c.order_index, c.rel_path
  LIMIT ?
`);
    lessonsStmts.set(n, stmt);
  }
  return stmt;
}

/**
 * Asset search over the pack library: 2,799 packs with names, categories, ecosystems
 * and marketplace metadata, for "do I already own something for this?". Transcript and
 * asset queries are built in search.mjs (prefix words, typo correction, OR fallback).
 * ORACLE_SEARCH_LEGACY=1 restores exact ANDed words, for comparing on a real library.
 */
const search = createSearch(db, { legacy: process.env.ORACLE_SEARCH_LEGACY === '1' });

/** Notes on how a search was relaxed, above the results, so the agent sees them first. */
function withNotes(notes, body) {
  return notes.length > 0 ? `${notes.map((n) => `Note: ${n}`).join('\n')}\n${body}` : body;
}

const coursesStmt = db.prepare(`
  SELECT a.name,
    SUM(CASE WHEN c.kind = 'video' THEN 1 ELSE 0 END) AS videos,
    ROUND(SUM(CASE WHEN c.kind = 'video' THEN COALESCE(c.duration_seconds, 0) END) / 3600.0, 1)
      AS hours,
    SUM(CASE WHEN c.kind = 'subtitle' THEN 1 ELSE 0 END) AS subs
  FROM assets a
  JOIN course_files c ON c.asset_id = a.id
  WHERE a.name LIKE '%' || ? || '%' ESCAPE '\\'
  GROUP BY a.id
  HAVING videos > 0
  ORDER BY a.name
`);

const tools = [
  {
    name: 'search_transcripts',
    description:
      'Full-text search over every indexed course transcript cue. Returns spoken lines with ' +
      'course, file, timestamp, and file_id/start_ms for follow-up context queries.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms (matched as literal words)' },
        limit: { type: 'number', description: 'Max hits, default 20' },
        course: { type: 'string', description: 'Optional course-name substring filter' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_context',
    description:
      'Surrounding cues from one transcript file around a timestamp — use after ' +
      'search_transcripts to read the full passage.',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'number', description: 'file_id from a search hit' },
        around_ms: { type: 'number', description: 'start_ms from a search hit' },
        window_s: { type: 'number', description: 'Seconds of context each side, default 90' },
      },
      required: ['file_id', 'around_ms'],
    },
  },
  {
    name: 'search_lessons',
    description:
      'Search LESSON TITLES across the library. Try this BEFORE search_transcripts when asking ' +
      'whether a topic is taught anywhere: instructors rarely speak their own lesson titles, so ' +
      'an entire module can be invisible to cue search. Terms are ANDed against the lesson path.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to match against the lesson path' },
        limit: { type: 'number', description: 'Max lessons, default 30' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_courses',
    description: 'List indexed courses with video counts, hours, and subtitle coverage.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional course-name substring filter' },
      },
    },
  },
  courseArcTool,
  ...assetTools,
  ...unityTools,
  ...docsTools,
].map((tool) => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: false } }));
const toolNames = new Set(tools.map((t) => t.name));
const unity = createUnityTools(db);
const courseArc = createCourseArc(db, { likeEscape, clampLimit });
const assets = createAssetTools(db, {
  search,
  exclude: (process.env.ORACLE_EXCLUDE ?? 'telegram')
    .split(';')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  engineRoot:
    process.env.ORACLE_ENGINE_ROOT ??
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Epic Games'),
});

/** Text, or `{text, structured, isError}` for the tools that declare an output schema. */
function callTool(name, args) {
  if (assets.names.has(name)) {
    return assets.call(
      name,
      name === 'search_assets' ? { ...args, limit: clampLimit(args.limit, 20, 100) } : args,
    );
  }
  if (unity.names.has(name)) return unity.call(name, args);
  if (docsToolNames.has(name)) return callDocsTool(name, args, docsDbPath);
  if (name === 'search_transcripts') {
    const limit = clampLimit(args.limit, 20, 100);
    const { rows, notes, empty } = search.transcripts(
      String(args.query ?? ''),
      limit,
      args.course ? likeEscape(String(args.course)) : '',
    );
    if (empty) return 'Empty query.';
    if (rows.length === 0) return 'No transcript cues matched.';
    const body = rows
      .map(
        (r) =>
          `[${r.course}] ${r.rel_path} @ ${stamp(r.start_ms)} — ${r.text}\n` +
          `  (file_id=${r.file_id}, start_ms=${r.start_ms}, video=${videoHint(r.abs_path)})`,
      )
      .join('\n');
    return withNotes(notes, body);
  }
  if (name === 'get_context') {
    // FTS5 UNINDEXED columns have no type affinity: a string file_id would silently
    // match nothing, so coerce and validate both numbers explicitly.
    const fileId = Math.trunc(asFinite(args.file_id, Number.NaN));
    const at = asFinite(args.around_ms, Number.NaN);
    if (!Number.isFinite(fileId) || !Number.isFinite(at)) {
      return 'file_id and around_ms must be numbers (take them from a search hit).';
    }
    const w = Math.max(1, asFinite(args.window_s, 90)) * 1000;
    const rows = contextStmt.all(fileId, at - w, at + w);
    if (rows.length === 0) return 'No cues in that window.';
    return rows.map((r) => `@ ${stamp(r.start_ms)}  ${r.text}`).join('\n');
  }
  if (name === 'search_lessons') {
    const limit = clampLimit(args.limit, 30, 200);
    const terms = String(args.query ?? '')
      .normalize('NFC')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (terms.length === 0) return 'Empty query.';
    // Escape LIKE wildcards so a query containing % or _ cannot match everything.
    const rows = lessonsStmtFor(terms.length).all(...terms.map((t) => `%${likeEscape(t)}%`), limit);
    if (rows.length === 0) return 'No lesson titles matched.';
    return rows
      .map((r) => {
        const mins = r.duration_seconds ? `${Math.round(r.duration_seconds / 60)}m` : '—';
        return `[${r.course}] ${r.rel_path}  (${mins})`;
      })
      .join('\n');
  }
  if (name === 'get_course_arc') return courseArc(args);
  if (name === 'list_courses') {
    const rows = coursesStmt.all(likeEscape(String(args.query ?? '')));
    if (rows.length === 0) return 'No courses matched.';
    return rows
      .map((r) => `${r.name} — ${r.videos} videos, ${r.hours ?? 0} h, ${r.subs} subtitle files`)
      .join('\n');
  }
  throw invalidParams(`Unknown tool: ${name}`);
}

function rpcError(code, message, data) {
  return Object.assign(new Error(message), { code, data });
}

function invalidParams(message) {
  return rpcError(-32602, message);
}

async function toolResult(params) {
  const name = params?.name;
  if (typeof name !== 'string' || !toolNames.has(name)) {
    throw invalidParams(`Unknown or missing tool name: ${name}`);
  }
  try {
    const out = await callTool(name, params.arguments ?? {});
    const { text, structured, isError } = typeof out === 'string' ? { text: out } : out;
    return {
      content: [{ type: 'text', text }],
      ...(structured ? { structuredContent: structured } : {}),
      ...(isError ? { isError: true } : {}),
    };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

/** A 2026-07-28 request: everything it needs travels with it, nothing is remembered. */
async function handleModern(method, params) {
  const meta = params?._meta ?? {};
  const version = meta['io.modelcontextprotocol/protocolVersion'];
  if (typeof version !== 'string') {
    throw invalidParams('Missing _meta io.modelcontextprotocol/protocolVersion');
  }
  if (!MODERN_VERSIONS.includes(version)) {
    throw rpcError(-32022, 'Unsupported protocol version', {
      supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
      requested: version,
    });
  }
  const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
  if (capabilities === null || typeof capabilities !== 'object') {
    throw invalidParams('Missing _meta io.modelcontextprotocol/clientCapabilities');
  }
  const complete = (result) => ({
    resultType: 'complete',
    ...result,
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
  });
  const cacheable = { ttlMs: LIST_TTL_MS, cacheScope: 'private' };
  if (method === 'server/discover') {
    return complete({
      supportedVersions: MODERN_VERSIONS,
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ...cacheable,
    });
  }
  if (method === 'tools/list') return complete({ tools, ...cacheable });
  if (method === 'tools/call') return complete(await toolResult(params));
  throw rpcError(-32601, `Method not found: ${method}`);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return undefined; // notifications need no reply
  if (
    method === 'server/discover' ||
    params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== undefined
  ) {
    return handleModern(method, params);
  }
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools };
  if (method === 'tools/call') return toolResult(params);
  throw rpcError(-32601, `Method not found: ${method}`);
}

const rl = createInterface({ input: process.stdin });
// Replies carry their request's id, so a slow asset tool does not hold up the rest.
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
    );
    return;
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    // Batches are not supported; any non-object (including arrays) is an Invalid Request.
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })}\n`,
    );
    return;
  }
  try {
    const result = await handle(msg);
    if (msg.id !== undefined && result !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
    }
  } catch (e) {
    if (msg.id !== undefined) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: e.code ?? -32603,
            message: e.message,
            ...(e.data ? { data: e.data } : {}),
          },
        })}\n`,
      );
    }
  }
});
