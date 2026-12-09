/**
 * get_course_arc: one course section in teaching order.
 *
 * A section is a narrative, not a menu: an intro states the goal, the middle lessons build
 * parts, a late one puts them together and the last ships the result. Title search returns
 * a flat list of paths and loses that shape, and it gives no way to read one particular
 * lesson. The arc returns the lessons in order, each with the id of its transcript (for
 * get_context), and the non-lesson files shipped beside them, which is how a finished
 * project folder shows up.
 */

const SUBTITLE = /\.(srt|vtt)$/i;
const LANGUAGE = /\.[a-z]{2,3}([_-][a-z]{2})?$/i;
const EXTENSION = /\.[^./]+$/;

export const courseArcTool = {
  name: 'get_course_arc',
  description:
    'Outline one course SECTION (a folder of lessons) in teaching order, with a transcript ' +
    'file_id per lesson and the other files shipped with the section. Call it before ' +
    'following a section end to end. Read the FIRST and LAST lessons with get_context ' +
    'before the middle ones: the first states the goal and the last shows the result, and ' +
    'together they tell you which meshes, rigs, animations and textures the section ' +
    'assumes you already have. A finished project in the companion files is something to ' +
    'check your result against, not something to copy from.',
  inputSchema: {
    type: 'object',
    properties: {
      section: {
        type: 'string',
        description: 'Part of the section folder name, such as "Fire Slash"',
      },
      course: {
        type: 'string',
        description: 'Optional course-name substring, to tell sections apart',
      },
      limit: { type: 'number', description: 'Max lessons, default 100' },
    },
    required: ['section'],
  },
};

const folderOf = (relPath) => relPath.slice(0, Math.max(relPath.lastIndexOf('/'), 0));
const fileOf = (relPath) => relPath.slice(relPath.lastIndexOf('/') + 1);
const fold = (text) => text.normalize('NFC').toLowerCase();

/** A folder on disk, from a path that may use either separator. */
function diskFolder(absPath) {
  return absPath.slice(0, Math.max(absPath.lastIndexOf('/'), absPath.lastIndexOf('\\')));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db with the `fold` SQL function registered
 * @param {{likeEscape: (s: string) => string, clampLimit: Function}} helpers
 */
export function createCourseArc(db, { likeEscape, clampLimit }) {
  // Lessons whose folder path, or whose course when they sit at its root, holds the text.
  const candidatesStmt = db.prepare(`
    SELECT c.asset_id, c.rel_path, a.name, COALESCE(a.display_title, a.name) AS course
    FROM course_files c
    JOIN assets a ON a.id = c.asset_id
    WHERE c.kind = 'video'
      AND (fold(c.rel_path) LIKE ? ESCAPE '\\' OR fold(a.name) LIKE ? ESCAPE '\\')
      AND fold(COALESCE(a.display_title, a.name) || ' ' || a.name) LIKE ? ESCAPE '\\'
    ORDER BY a.name, c.rel_path
    LIMIT 5000
  `);
  const filesStmt = db.prepare(`
    SELECT id, rel_path, abs_path, kind, order_index, duration_seconds
    FROM course_files
    WHERE asset_id = ? AND (? = '' OR rel_path LIKE ? ESCAPE '\\')
    ORDER BY order_index, rel_path
  `);

  return function courseArc(args) {
    const section = fold(String(args.section ?? '').trim());
    if (!section) return 'Empty section.';
    const course = fold(String(args.course ?? '').trim());
    const limit = clampLimit(args.limit, 100, 400);
    const like = `%${likeEscape(section)}%`;

    // One entry per (course, folder) whose folder name holds the text. A course whose
    // lessons sit at its root is its own single section, matched by the course name.
    const sections = new Map();
    // Sections of a course whose own name holds the text: offered when no folder does.
    const ofNamedCourse = new Map();
    for (const row of candidatesStmt.all(like, like, `%${likeEscape(course)}%`)) {
      const folder = folderOf(row.rel_path);
      const key = `${row.asset_id}\u0000${folder}`;
      const named = fold(`${row.course} ${row.name}`).includes(section);
      // The query also returns lessons whose own file name holds the text: not a section.
      const into = fold(folder || row.course).includes(section)
        ? sections
        : named
          ? ofNamedCourse
          : null;
      if (!into) continue;
      const entry = into.get(key) ?? { ...row, folder, lessons: 0 };
      entry.lessons++;
      into.set(key, entry);
    }
    // A section that holds lessons in a subfolder matches twice, once as itself and once
    // as the path of that subfolder. The folder whose own name holds the text is meant.
    if (sections.size > 1) {
      const byName = [...sections].filter(([, s]) =>
        fold(s.folder.slice(s.folder.lastIndexOf('/') + 1) || s.course).includes(section),
      );
      if (byName.length === 1) {
        sections.clear();
        sections.set(...byName[0]);
      }
    }
    const listed = (found) => {
      const lines = [...found.values()]
        .slice(0, 30)
        .map((s) => `[${s.course}] ${s.folder || '(course root)'}  (${s.lessons} lessons)`);
      return lines.join('\n') + (found.size > 30 ? `\n... ${found.size - 30} more` : '');
    };
    if (sections.size === 0) {
      return ofNamedCourse.size === 0
        ? 'No section matched.'
        : `No section folder has that name, but a course does. Its sections:\n${listed(ofNamedCourse)}`;
    }
    if (sections.size > 1) {
      return `${sections.size} sections match. Pass more of the folder name, or \`course\`, to pick one:\n${listed(sections)}`;
    }

    const [{ asset_id: assetId, folder, course: title }] = sections.values();
    const prefix = folder ? `${likeEscape(folder)}/%` : '';
    const files = filesStmt.all(assetId, folder, prefix);
    // Lessons are the videos directly in the folder; anything deeper is shipped with it.
    const direct = (f) => folderOf(f.rel_path) === folder;
    const lessons = files.filter((f) => f.kind === 'video' && direct(f));
    const name = (f) => fileOf(f.rel_path).replace(EXTENSION, '');
    // A subtitle belongs to the lesson its name starts with: `lesson.mp4.srt`,
    // `lesson.srt` and `lesson.en_US.vtt` all belong to `lesson.mp4`. The names are
    // tried against the lessons that exist, longest first, because a lesson's own name
    // can end in something that looks like a language tag (`Mesh v2.fx.mp4`).
    const lessonOf = new Map(
      lessons.flatMap((l) => [fold(fileOf(l.rel_path)), fold(name(l))].map((n) => [n, l])),
    );
    const subtitles = new Map();
    for (const f of files) {
      if (f.kind !== 'subtitle' || !direct(f)) continue;
      const whole = fold(fileOf(f.rel_path).replace(SUBTITLE, ''));
      const lesson = lessonOf.get(whole) ?? lessonOf.get(whole.replace(LANGUAGE, ''));
      if (lesson && !subtitles.has(lesson)) subtitles.set(lesson, f.id);
    }
    const minutes = (s) => (s ? `${Math.round(s / 60)}m` : '—');
    // When the list is cut, the last lesson still shows: it is one of the two to read.
    const cut = lessons.length > limit;
    const shown = cut ? lessons.slice(0, Math.max(limit - 1, 1)) : lessons;
    const last = lessons.length - 1;
    const width = Math.max(...[...shown, lessons[last]].map((l) => name(l).length));
    const hours = lessons.reduce((n, l) => n + (l.duration_seconds ?? 0), 0) / 3600;
    const line = (lesson, i) => {
      const sub = subtitles.get(lesson);
      const mark = i === 0 ? '  [FIRST — goal]' : i === last ? '  [LAST — result]' : '';
      const id = sub ? `sub_id=${sub}` : 'no transcript';
      return `  ${String(i + 1).padStart(2)}. ${name(lesson).padEnd(width)}  ${minutes(lesson.duration_seconds).padStart(4)}  ${id}${mark}`;
    };
    const body = shown.map(line);
    if (cut) {
      const hidden = lessons.length - shown.length - (last > 0 ? 1 : 0);
      if (hidden > 0) body.push(`  ... ${hidden} more`);
      if (last > 0) body.push(line(lessons[last], last));
    }

    const extras = files.filter(
      (f) => !(direct(f) && (f.kind === 'video' || f.kind === 'subtitle')),
    );
    const inside = (f) => f.rel_path.slice(folder ? folder.length + 1 : 0);
    const shipped = new Set(
      extras
        .map(inside)
        .filter((p) => p.includes('/'))
        .map((p) => p.split('/')[0]),
    );
    const companion = extras.length
      ? [
          '',
          `COMPANION FILES (${extras.length}):`,
          ...extras.slice(0, 12).map((f) => `  ${f.kind}  ${inside(f)}`),
          ...(extras.length > 12 ? [`  ... ${extras.length - 12} more`] : []),
          ...(shipped.size
            ? [
                '',
                `  Folder(s) shipped with this section: ${[...shipped].join(', ')}`,
                '  Only indexed file kinds are listed: look in the folder on disk for the rest',
                '  (.uproject and .uasset files are not indexed).',
              ]
            : []),
        ]
      : [];

    return [
      `${title} — ${folder || '(course root)'}  (${lessons.length} lessons, ${hours.toFixed(1)} h)`,
      `DIR: ${diskFolder(lessons[0].abs_path)}`,
      '',
      ...body,
      ...companion,
      '',
      'Read [FIRST] and [LAST] with get_context(file_id=sub_id, around_ms=0, window_s=600) before building.',
    ].join('\n');
  };
}
