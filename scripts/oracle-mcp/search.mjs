/**
 * Query building for the Oracle's FTS5 searches: what turns an agent's words into a MATCH
 * expression, and what to try when that expression finds too little.
 *
 * Three steps, each only when the one before found fewer than `FEW` hits:
 *
 *   1. Every word, ANDed. Asset and docs words also prefix-match (`"water"*`), like the
 *      app's search box. Transcript words do not: spoken words are whole words, porter
 *      stemming already covers word forms, and a prefix on a 4.6M-cue index is expensive.
 *   2. Typo correction. A word with no hits at all is swapped for the nearest word in the
 *      index's own vocabulary (read through an `fts5vocab` table), and step 1 runs again.
 *   3. Transcripts and assets: any of the words (`OR`), common English words dropped,
 *      ranked by BM25, which already puts rows holding more of the words first. A cue is
 *      one subtitle line, so "how to add a ribbon renderer in niagara" never has every
 *      word in one cue.
 *
 * Every relaxation is reported back as a note, so the agent knows what it is looking at.
 *
 * `legacy: true` turns all of it off (exact words, ANDed, nothing else): the scoring
 * script uses it to compare against the old behaviour on a real library.
 */

/** Below this many hits a search tries the next, looser step. */
export const FEW = 5;

// Dropped from the OR step, where they would match most of the corpus and swamp the
// ranking, and from a prefix AND step that has other words: `"a"*` and `"do"*` match
// almost every pack, so "do I have a sci fi pack" ranked on them and returned junk.
// Exact transcript AND steps keep every word.
const STOPWORDS = new Set(
  (
    'a an and are as at be but by can do does did for from had has have how i if in into ' +
    'is it its just me my no not now of on or our so than that the their them then there ' +
    'these they this to too up us was we were what when where which who why will with ' +
    'would you your ' +
    // Spoken filler that is in a large share of transcript cues.
    'about all also any actually basically get going gonna here just like one ok okay ' +
    'out really some use very want'
  ).split(' '),
);

const ASSET_NOISE = new Set(['pack', 'packs', 'asset', 'assets']);

/** Concatenate result lists best first, keeping each row once (by `key`), up to `limit`. */
export function mergeTiers(tiers, key, limit) {
  const seen = new Set();
  const out = [];
  for (const row of tiers.flat()) {
    const k = key(row);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out.slice(0, limit);
}

/** Split a query into words, dropping FTS syntax characters that cannot be quoted away. */
export function queryTerms(query) {
  return String(query ?? '')
    .split(/\s+/)
    .map((t) => t.replaceAll('"', ''))
    .filter(Boolean);
}

/** True for a common English word that carries no meaning in a search. */
export function isStopword(term) {
  return STOPWORDS.has(term.toLowerCase());
}

// Prefix only plain words: `"c++"*` would tokenize to `c*` and match everything with a c.
// Never a stopword, which as a prefix matches most of the index.
function quote(term, prefix) {
  const plain = /^[\p{L}\p{N}]+$/u.test(term) && !isStopword(term);
  return `"${term}"${prefix && plain ? '*' : ''}`;
}

export function andQuery(terms, prefix) {
  return terms.map((t) => quote(t, prefix)).join(' ');
}

export function orQuery(terms, prefix) {
  return terms.map((t) => quote(t, prefix)).join(' OR ');
}

/**
 * Words worth keeping in an OR query, without stopwords or the caller's `noise` words.
 * None if every word is one: an OR of only common words would rank most of the
 * transcript corpus (seconds at 4.6M cues) for results that mean nothing.
 */
export function contentTerms(terms, noise) {
  return terms.filter((t) => !isStopword(t) && !noise?.has(t.toLowerCase()));
}

/** Optimal string alignment distance: Levenshtein plus adjacent transpositions. */
export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev2 = null;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prev2[j - 2] + 1);
      }
      cur.push(d);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[n];
}

/** How many edits a word of this length may need to count as a typo of another. */
function maxEdits(length) {
  if (length < 4) return 0;
  return length < 8 ? 1 : 2;
}

// The index stores porter stems ("materials" → "materi"), so a correctly spelled word can
// sit a suffix away from its vocabulary entry. Comparing the stripped forms too keeps a
// typo of a suffixed word ("matrials") within reach of its stem.
const SUFFIXES = [
  'ations',
  'ation',
  'ions',
  'ion',
  'ings',
  'ing',
  'als',
  'al',
  'ers',
  'er',
  'ies',
  'es',
  'ed',
  's',
  // Porter drops a silent e ("database" → "databas"), so "databse" is one edit from the
  // stem only once its own e is gone too.
  'e',
];
function forms(word) {
  const out = [word];
  for (const s of SUFFIXES) {
    if (word.length - s.length >= 4 && word.endsWith(s)) out.push(word.slice(0, -s.length));
  }
  return out;
}

/**
 * Pick the vocabulary word a misspelt word most likely meant: fewest edits, then the word
 * in the most rows. Candidates share the first letter (a first-letter typo is not caught;
 * the trade is reading one slice of the vocabulary instead of all of it).
 *
 * @param {string} word lower-cased query word
 * @param {{term: string, doc: number}[]} vocab entries starting with the same letter
 */
export function nearestTerm(word, vocab) {
  const limit = maxEdits(word.length);
  if (limit === 0) return null;
  const tries = forms(word);
  let best = null;
  for (const { term, doc } of vocab) {
    let d = Number.POSITIVE_INFINITY;
    for (const f of tries) {
      if (Math.abs(f.length - term.length) > limit) continue;
      d = Math.min(d, editDistance(f, term));
    }
    if (d > limit) continue;
    if (!best || d < best.d || (d === best.d && doc > best.doc)) best = { term, doc, d };
  }
  return best?.term ?? null;
}

/**
 * The longest vocabulary word the typed word starts with. Porter can cut a word far below
 * what a person types ("narrative" is stored as "narr"), so a partial word longer than the
 * stem ("narrat") or a typo past it ("narraitve") is too many edits from anything, yet
 * starts with the stem. Used only when nearestTerm finds nothing. The stem must be at
 * least 4 letters and at most 5 short of the typed word, so "materail" cannot fall back
 * to "ma". Ties go to the word in the most rows.
 *
 * @param {string} word lower-cased query word
 * @param {{term: string, doc: number}[]} vocab entries starting with the same letter
 */
export function stemPrefix(word, vocab) {
  let best = null;
  for (const { term, doc } of vocab) {
    if (term.length < 4 || term.length >= word.length || word.length - term.length > 5) continue;
    if (!word.startsWith(term)) continue;
    if (
      !best ||
      term.length > best.term.length ||
      (term.length === best.term.length && doc > best.doc)
    ) {
      best = { term, doc };
    }
  }
  return best?.term ?? null;
}

/**
 * Bind the searches to an open database (read-only is fine: the vocabulary tables are
 * TEMP, which SQLite allows on a read-only connection).
 */
export function createSearch(db, { legacy = false } = {}) {
  const vocabTables = new Map();
  function vocabFor(ftsTable) {
    let name = vocabTables.get(ftsTable);
    if (!name) {
      name = `oracle_vocab_${ftsTable}`;
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.${name} USING fts5vocab(main, ${ftsTable}, 'row')`,
      );
      vocabTables.set(ftsTable, name);
    }
    return name;
  }
  const probes = new Map();
  function hasHit(ftsTable, term, prefix) {
    let stmt = probes.get(ftsTable);
    if (!stmt) {
      stmt = db.prepare(`SELECT 1 FROM ${ftsTable} WHERE ${ftsTable} MATCH ? LIMIT 1`);
      probes.set(ftsTable, stmt);
    }
    return stmt.get(quote(term, prefix)) !== undefined;
  }
  const vocabStmts = new Map();
  // One slice per first letter, kept for the life of the server: reading a slice of a
  // 4.6M-cue index costs tens of milliseconds and the vocabulary only changes on rescan.
  const vocabCache = new Map();
  function vocabSlice(ftsTable, first) {
    const cacheKey = `${ftsTable}\u0000${first}`;
    const cached = vocabCache.get(cacheKey);
    if (cached) return cached;
    const table = vocabFor(ftsTable);
    let stmt = vocabStmts.get(table);
    if (!stmt) {
      stmt = db.prepare(`SELECT term, doc FROM temp.${table} WHERE term >= ? AND term < ?`);
      vocabStmts.set(table, stmt);
    }
    const next = String.fromCodePoint(first.codePointAt(0) + 1);
    const rows = stmt.all(first, next);
    vocabCache.set(cacheKey, rows);
    return rows;
  }

  /**
   * Swap words with no hits for their nearest vocabulary word. Vocabulary words are
   * porter stems, and a stem fed back through the porter tokenizer can be stemmed again
   * ("databas" → "databa", which matches nothing), so a correction is always searched as
   * a prefix: `"databas"*` matches the stored stem and every word built on it. Words with
   * digits are left alone: "4090" is not a typo of "4080".
   */
  function correct(ftsTable, terms, prefix) {
    const fixes = [];
    // term → the vocabulary words it now stands for, each searched as a prefix.
    const stems = new Map();
    const out = terms.map((t) => {
      const lower = t.toLowerCase();
      if (maxEdits(lower.length) === 0 || /\d/.test(lower)) return t;
      const hit = hasHit(ftsTable, lower, prefix);
      if (hit && !prefix) return t;
      const slice = vocabSlice(ftsTable, String.fromCodePoint(lower.codePointAt(0)));
      if (hit) {
        // The word matches something, but the search still found too little: also take
        // the stem it starts with. "narrat"* can hit a pack mentioning a "narrator" while
        // the Narrative pack, stored as "narr", stays out of reach.
        // Prefix searches only: a whole transcript word is stemmed by the tokenizer itself.
        const stem = prefix ? stemPrefix(lower, slice) : null;
        if (!stem) return t;
        fixes.push(`"${t}" also as words starting "${stem}"`);
        stems.set(lower, [lower, stem]);
        return lower;
      }
      // Nearest word by edits first; the stem the word starts with only when nothing is
      // close. On a real library "farmework" → "framework" is right, and adding its stem
      // "farm" as well put FarmTools first.
      const fix = nearestTerm(lower, slice) ?? stemPrefix(lower, slice);
      const alts = fix ? [fix] : [];
      if (alts.length === 0) return t;
      fixes.push(`"${t}" → words starting ${alts.map((a) => `"${a}"`).join(' or ')}`);
      stems.set(alts[0], alts);
      return alts[0];
    });
    return { terms: out, fixes, stems };
  }

  /**
   * `and` or `or` query over terms; corrected words match any of their stems as prefixes.
   * Join ANDs with an explicit ' AND ': FTS5 rejects an implicit AND before a parenthesis.
   */
  function build(terms, prefix, stems, joiner) {
    return terms
      .map((t) => {
        const alts = stems.get(t);
        if (!alts) return quote(t, prefix);
        return alts.length === 1
          ? quote(alts[0], true)
          : `(${alts.map((a) => quote(a, true)).join(' OR ')})`;
      })
      .join(joiner);
  }

  /**
   * Run `run(match, limit)` through the steps above. Rows are deduplicated by `key(row)`.
   * Returns { rows, notes }.
   */
  function staged(ftsTable, query, limit, run, key, { prefix, orFallback, noise }) {
    let terms = queryTerms(query);
    if (terms.length === 0) return { rows: [], notes: [], empty: true };
    if (legacy) return { rows: run(andQuery(terms, false), limit), notes: [] };
    const typed = terms;
    if (prefix) {
      // Common words only add prefix noise once there is something else to search for.
      const kept = contentTerms(terms, noise);
      if (kept.length > 0) terms = kept;
    }

    let stems = new Map();
    let rows = run(andQuery(terms, prefix), limit);
    if (prefix && rows.length > 0) {
      // Best matches first: every typed word as a whole word ("Like A Dragon" for "like a
      // dragon"), then the real words whole, then partial words. BM25 alone cannot tell
      // "explosions" from "explosion1" once both match "explos"*, so a prefab folder named
      // Niagara_Water_Explosion1 outranked the Niagara Explosions pack on its short name.
      // Each tier is a subset of the prefix result, so none adds rows it lacks.
      const tiers = [];
      if (typed.length !== terms.length) tiers.push(run(andQuery(typed, false), limit));
      tiers.push(run(andQuery(terms, false), limit), rows);
      rows = mergeTiers(tiers, key, limit);
    }
    const notes = [];
    const enough = Math.min(FEW, limit);
    if (rows.length >= enough) return { rows, notes };

    const fixed = correct(ftsTable, terms, prefix);
    if (fixed.fixes.length > 0) {
      terms = fixed.terms;
      stems = fixed.stems;
      const again = run(build(terms, prefix, stems, ' AND '), limit);
      notes.push(`Matched loosely: ${fixed.fixes.join('; ')}.`);
      rows = again;
      if (rows.length >= enough) return { rows, notes };
    }

    if (orFallback) {
      // "the pack" still searches "pack": drop noise words only when others remain.
      const content = contentTerms(terms, noise);
      const loose = content.length > 0 ? content : contentTerms(terms);
      // Asset names are often two words joined ("world scape" for WorldScape), so the
      // loose step also tries each neighbouring pair as one word.
      const pairs = [];
      if (prefix) {
        for (let i = 0; i < loose.length - 1; i++) {
          if (/^\p{L}+$/u.test(loose[i]) && /^\p{L}+$/u.test(loose[i + 1])) {
            pairs.push(`${loose[i]}${loose[i + 1]}`.toLowerCase());
          }
        }
      }
      const strictQuery = build(terms, prefix, stems, ' AND ');
      const looseQuery = build(loose.concat(pairs), prefix, stems, ' OR ');
      if (loose.length > 0 && looseQuery !== strictQuery) {
        const seen = new Set(rows.map(key));
        const extra = run(looseQuery, limit).filter((r) => !seen.has(key(r)));
        if (extra.length > 0) {
          const kept = extra.slice(0, limit - rows.length);
          notes.push(
            rows.length > 0
              ? `Only ${rows.length} result(s) had every word; the rest match some of: ${loose.join(', ')}.`
              : `No result had every word; these match some of: ${loose.join(', ')}.`,
          );
          rows = rows.concat(kept);
        }
      }
    }
    return { rows, notes };
  }

  const transcriptSql = (extra) => `
    SELECT q.id AS cue_id, q.text, q.file_id, q.start_ms, c.rel_path, c.abs_path, a.name AS course
    FROM transcript_fts t
    JOIN transcript_cues q ON q.id = t.rowid
    JOIN course_files c ON c.id = q.file_id
    JOIN assets a ON a.id = c.asset_id
    WHERE transcript_fts MATCH ? ${extra}
    ORDER BY rank
    LIMIT ?`;
  const transcriptStmt = db.prepare(transcriptSql(''));
  const transcriptInCourseStmt = db.prepare(
    transcriptSql("AND a.name LIKE '%' || ? || '%' ESCAPE '\\'"),
  );

  /**
   * Same weights as the app's search box (`searchAssets` in db/repos/assets.ts): name
   * 10x, tags 5x, Orbital title 8x. scan_search_text (split names, DCC and Unity context)
   * takes the default 1x.
   */
  const assetsStmt = db.prepare(`
    SELECT a.id, a.name, a.orbital_title, a.file_path, a.file_size, a.asset_type,
           a.orbital_categories, a.orbital_seller_name, a.scan_location_id,
           COALESCE(a.asset_ecosystem, a.ecosystem, 'unknown') AS ecosystem
    FROM assets a
    JOIN assets_fts f ON f.rowid = a.id
    WHERE assets_fts MATCH ?
      AND a.content_format IS NULL
      AND a.missing_since IS NULL
      AND (? = '' OR a.asset_type = ?)
      AND (? = '' OR COALESCE(a.asset_ecosystem, a.ecosystem, 'unknown') = ?)
    ORDER BY bm25(assets_fts, 10.0, 1.0, 5.0, 8.0, 2.0, 2.0, 1.0, 0.75)
    LIMIT ?`);

  return {
    /** @param {string} likeCourse already LIKE-escaped course filter, or '' for none */
    transcripts(query, limit, likeCourse = '') {
      const run = likeCourse
        ? (match, n) => transcriptInCourseStmt.all(match, likeCourse, n)
        : (match, n) => transcriptStmt.all(match, n);
      return staged('transcript_fts', query, limit, run, (r) => r.cue_id, {
        prefix: false,
        orFallback: true,
      });
    },
    /** @param {{type?: string, ecosystem?: string}} filters exact values, '' for any */
    assets(query, limit, { type = '', ecosystem = '' } = {}) {
      return staged(
        'assets_fts',
        query,
        limit,
        (m, n) => assetsStmt.all(m, type, type, ecosystem, ecosystem, n),
        (r) => r.id,
        {
          prefix: true,
          orFallback: true,
          // Words an agent puts around a pack name ("do I have a corridor pack"). Few
          // pack names hold them, so requiring them sank the pack that was asked for.
          noise: ASSET_NOISE,
        },
      );
    },
  };
}
