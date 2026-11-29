import {
  Activity,
  FileArchive,
  FolderTree,
  FolderX,
  ImageOff,
  type LucideIcon,
  Ruler,
} from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Badge } from '@/components/ui/badge';
import { trpc } from '@/ipc/trpc';
import { cn } from '@/lib/cn';
import { formatCount } from '@/lib/format';
import { openFolder } from '@/lib/openFolder';

type DiagnosticKind =
  | 'archive-only'
  | 'depth-limit-abandoned'
  | 'thumbnail-failed'
  | 'path-near-max-length'
  | 'unreadable-folder';

interface KindMeta {
  readonly label: string;
  readonly icon: LucideIcon;
  /** What happened. */
  readonly cause: string;
  /** What the user can do about it. */
  readonly remedy: string;
}

const KINDS: Record<DiagnosticKind, KindMeta> = {
  'archive-only': {
    label: 'Archives not extracted',
    icon: FileArchive,
    cause: 'These folders hold only .rar/.zip/.7z files, so there is nothing to index inside them.',
    remedy: 'Extract them, then scan again.',
  },
  'depth-limit-abandoned': {
    label: 'Buried too deep',
    icon: FolderTree,
    cause: 'The pack finder hit its depth limit before reaching any content.',
    remedy: 'Flatten redundant wrapper folders (PackName\\PackName\\PackName), then scan again.',
  },
  'thumbnail-failed': {
    label: 'No thumbnail',
    icon: ImageOff,
    cause: 'The pack was indexed, but no preview image could be produced for its card.',
    remedy: 'Usually harmless — the card falls back to a folder icon.',
  },
  'path-near-max-length': {
    label: 'Paths near the length limit',
    icon: Ruler,
    cause: 'These packs contain paths close to the Windows 260-character MAX_PATH limit.',
    remedy: 'Move them closer to the drive root, or shorten the folder names.',
  },
  'unreadable-folder': {
    label: 'Could not be read',
    icon: FolderX,
    cause:
      'These folders failed to open during the last scan (permissions, a busy file, a dropped network share). Anything already indexed under them was kept as it was.',
    remedy: 'Check the folder opens in Explorer or Finder, then scan again.',
  },
};

const KIND_ORDER: readonly DiagnosticKind[] = [
  'archive-only',
  'depth-limit-abandoned',
  'thumbnail-failed',
  'path-near-max-length',
  'unreadable-folder',
];

/**
 * Kinds where the scanner left something out of the library. The other two
 * (no thumbnail, long paths) were indexed and only carry a warning, so they
 * must not swell the "skipped" count: a library whose packs simply have no
 * preview read as "2,000 skipped".
 */
const SKIPPED_KINDS: ReadonlySet<DiagnosticKind> = new Set([
  'archive-only',
  'depth-limit-abandoned',
  'unreadable-folder',
]);

function openLocation(path: string) {
  void openFolder(path);
}

/**
 * Library Health — the account of what the last scan could NOT index.
 *
 * The point of this view is that a missing card and an empty folder used to
 * look identical. Every row here is something the scanner skipped or could
 * only partly process, paired with the reason and the fix.
 */
export function LibraryHealthView() {
  const [selected, setSelected] = useState<DiagnosticKind | null>(null);
  const summary = trpc.libraryHealth.summary.useQuery();
  const detail = trpc.libraryHealth.list.useQuery(
    { kind: selected ?? 'archive-only' },
    { enabled: selected !== null },
  );

  const counts = new Map<string, number>((summary.data ?? []).map((r) => [r.kind, r.count]));
  const total = (summary.data ?? []).reduce((sum, r) => sum + r.count, 0);
  const skipped = (summary.data ?? []).reduce(
    (sum, r) => sum + (SKIPPED_KINDS.has(r.kind as DiagnosticKind) ? r.count : 0),
    0,
  );
  const selectedMeta = selected ? KINDS[selected] : null;

  return (
    <div className="flex h-full w-full flex-col overflow-auto px-6 py-6">
      <PageHeader
        title="Library health"
        icon={Activity}
        description="What the last scan could not index or fully process, and why."
        actions={
          <Badge variant={skipped > 0 ? 'outline' : 'default'} className="font-mono tabular-nums">
            {formatCount(skipped)} skipped
          </Badge>
        }
      />

      {summary.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-md border border-dashed border-danger-500/40 bg-danger-500/5 py-16 text-center">
          <Activity size={32} strokeWidth={1.25} className="text-danger-500/70" />
          <p className="font-display cap-14 font-medium text-surface-200">
            Couldn't load diagnostics
          </p>
          <p className="max-w-md cap-12 text-surface-400">{summary.error.message}</p>
        </div>
      ) : total === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-md border border-dashed border-surface-800 bg-surface-900/30 py-16 text-center">
          <Activity size={32} strokeWidth={1.25} className="text-surface-600" />
          <p className="font-display cap-14 font-medium text-surface-200">Nothing skipped</p>
          <p className="max-w-md cap-12 text-surface-400">
            Either every folder in your scan locations was indexed, or no scan has run since this
            view was added. Run a scan to populate it.
          </p>
        </div>
      ) : (
        <>
          {/* Five kinds: 3 + 2 at 1024px, one row from 1280px. Four columns left
              "Could not be read" alone on a second row. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
            {KIND_ORDER.map((kind) => {
              const meta = KINDS[kind];
              const Icon = meta.icon;
              const count = counts.get(kind) ?? 0;
              const active = selected === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  disabled={count === 0}
                  aria-pressed={active}
                  onClick={() => setSelected(active ? null : kind)}
                  className={cn(
                    'rounded-md border p-3 text-left transition-colors',
                    count === 0
                      ? 'cursor-default border-surface-800/40 bg-surface-900/20 opacity-50'
                      : 'cursor-pointer border-surface-800/60 bg-surface-900/40 hover:border-surface-700',
                    active && 'border-accent-500 bg-surface-900/70',
                  )}
                >
                  <div className="flex items-center gap-2 text-surface-400">
                    <Icon size={14} aria-hidden />
                    <span className="cap-11 uppercase tracking-wide">{meta.label}</span>
                  </div>
                  {/* Capsize trims each line to cap height, so margins here are
                      the whole gap between lines of text: mt-1 left the count
                      touching its description. */}
                  <div className="mt-3 font-mono cap-23 font-semibold tabular-nums text-surface-50">
                    {formatCount(count)}
                  </div>
                  <p className="mt-2.5 cap-11-prose text-surface-500">{meta.cause}</p>
                </button>
              );
            })}
          </div>

          {selected && selectedMeta ? (
            <section className="mt-6 min-w-0">
              <div className="mb-2 flex items-baseline justify-between gap-3">
                <h2 className="font-display cap-14 font-medium text-surface-100">
                  {selectedMeta.label}
                </h2>
                <p className="cap-11 text-surface-400">{selectedMeta.remedy}</p>
              </div>
              {detail.isLoading ? (
                <p className="cap-12 text-surface-400">Loading…</p>
              ) : (
                <ul className="divide-y divide-surface-800/60 overflow-hidden rounded-md border border-surface-800/60">
                  {(detail.data ?? []).map((row) => (
                    <li key={row.id} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => openLocation(row.path)}
                        title="Open in file explorer"
                        className="w-full cursor-pointer px-3 py-2 text-left transition-colors hover:bg-surface-900/60"
                      >
                        <p className="truncate font-mono cap-11 text-surface-200">{row.path}</p>
                        <p className="truncate cap-11 text-surface-500">{row.detail}</p>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {/* ponytail: the repo caps the drill-down at 500 rows. Say so
                  rather than paginating — the list is for spot-checking, and
                  the count on the card above is the real number. */}
              {(detail.data?.length ?? 0) >= 500 ? (
                <p className="mt-2 cap-11 text-surface-500">
                  Showing the first 500 of {formatCount(counts.get(selected) ?? 0)}.
                </p>
              ) : null}
            </section>
          ) : (
            <p className="mt-6 cap-12 text-surface-500">Select a category to see the paths.</p>
          )}
        </>
      )}
    </div>
  );
}
