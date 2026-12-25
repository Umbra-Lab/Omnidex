import { useNavigate, useSearch } from '@tanstack/react-router';
import { ExternalLink, FileUp, FolderOpen, Search, Star } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toaster';
import { trpc } from '@/ipc/trpc';
import { cn } from '@/lib/cn';
import { formatCount } from '@/lib/format';
import { openFolder } from '@/lib/openFolder';

export type FabLibraryFilter = 'all' | 'local' | 'maybe' | 'fab-only';

export const FAB_LIBRARY_FILTERS: readonly FabLibraryFilter[] = [
  'all',
  'local',
  'maybe',
  'fab-only',
];

const FILTER_LABEL: Record<FabLibraryFilter, string> = {
  all: 'Everything',
  local: 'On this PC',
  maybe: 'Maybe on this PC',
  'fab-only': 'On Fab, not downloaded',
};

/** How a match was decided, in the reader's words. */
const MATCH_WHY: Record<string, string> = {
  'listing-id': 'Same Fab listing id',
  'same-name': 'Folder has the same name',
  'short-name': 'Same one-word name; too common to be sure',
  'close-name': 'Similar folder name; check it',
};

/** "UE 5.1–5.4" from ["UE_5.1", …]; the range is what a person scans for. */
export function engineRange(versions: readonly string[]): string | null {
  const nums = versions
    .map((v) => /(\d+)\.(\d+)/.exec(v))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ major: Number(m[1]), minor: Number(m[2]) }))
    .sort((a, b) => a.major - b.major || a.minor - b.minor);
  if (nums.length === 0) return null;
  const lo = nums[0];
  const hi = nums[nums.length - 1];
  const fmt = (v: { major: number; minor: number }) => `${v.major}.${v.minor}`;
  return lo === hi || fmt(lo) === fmt(hi) ? `UE ${fmt(lo)}` : `UE ${fmt(lo)}–${fmt(hi)}`;
}

const TYPE_LABEL: Record<string, string> = {
  '3d-model': '3D model',
  'tool-and-plugin': 'Tool or plugin',
  'game-template': 'Game template',
  environment: 'Environment',
  animation: 'Animation',
  audio: 'Audio',
  material: 'Material',
  vfx: 'VFX',
  ui: 'UI',
  'game-system': 'Game system',
  'education-tutorial': 'Tutorial',
  decal: 'Decal',
  hdri: 'HDRI',
  brush: 'Brush',
  atlas: 'Atlas',
  'smart-asset': 'Smart asset',
};

function typeLabel(raw: string | null): string | null {
  if (!raw) return null;
  return TYPE_LABEL[raw] ?? raw.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * The Fab account library beside the packs on disk.
 *
 * The two mostly don't overlap: a Fab account owns hundreds of listings that
 * were never downloaded, and the scanned folders hold packs from everywhere
 * else. This page lists every listing the account owns and says, per row,
 * whether it is on this PC, maybe on this PC (a similar folder name only), or
 * on Fab and not downloaded. Nothing here downloads or moves anything.
 */
export function FabLibraryView() {
  const search = useSearch({ strict: false }) as { status?: string };
  const navigate = useNavigate();
  const filter: FabLibraryFilter = FAB_LIBRARY_FILTERS.includes(search.status as FabLibraryFilter)
    ? (search.status as FabLibraryFilter)
    : 'all';
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const utils = trpc.useUtils();

  const summary = trpc.fab.librarySummary.useQuery();
  const list = trpc.fab.library.useQuery({
    status: filter === 'all' ? null : filter,
    search: deferredQuery.trim() || null,
    limit: 1000,
  });

  const importFile = trpc.fab.importLibraryFile.useMutation({
    onSuccess: (r) => {
      if (!r.ok) {
        toast.error("Couldn't import that list", { description: r.message });
        return;
      }
      void utils.fab.invalidate();
      toast.success(
        `Imported ${formatCount(r.total)} Fab listings · ${formatCount(r.local)} on this PC`,
      );
    },
    onError: (err) => toast.error(err.message),
  });

  const pickFile = async () => {
    const picked = await window.omnidex?.dialog?.openFile({
      title: 'Import a Fab library list',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) importFile.mutate({ path });
  };

  const setFilter = (next: FabLibraryFilter) => {
    void navigate({ to: '/fab-library', search: next === 'all' ? {} : { status: next } });
  };

  const s = summary.data;
  const counts: Record<FabLibraryFilter, number> = {
    all: s?.total ?? 0,
    local: s?.local ?? 0,
    maybe: s?.maybe ?? 0,
    'fab-only': s?.fabOnly ?? 0,
  };
  const rows = list.data?.rows ?? [];
  const empty = summary.isSuccess && (s?.total ?? 0) === 0;

  return (
    <div className="flex h-full w-full flex-col overflow-auto px-6 py-6">
      <PageHeader
        title="Fab library"
        icon={Star}
        description={
          s?.syncedAt
            ? `Everything your Fab account owns, beside the packs on this PC. Synced ${new Date(s.syncedAt).toLocaleString()}.`
            : 'Everything your Fab account owns, beside the packs on this PC.'
        }
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void pickFile()}
            disabled={importFile.isPending}
          >
            <FileUp size={14} aria-hidden />
            Import list
          </Button>
        }
      />

      {empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-md border border-dashed border-surface-800 bg-surface-900/30 py-16 text-center">
          <Star size={32} strokeWidth={1.25} className="text-surface-600" />
          <p className="font-display cap-14 font-medium text-surface-200">No Fab library yet</p>
          <p className="max-w-md cap-12-prose text-surface-400">
            Sync it from Settings → Marketplace with your Epic sign-in, or import a list the Unreal
            editor's Fab plugin exported. Your folders are not touched either way.
          </p>
        </div>
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Where the listing is"
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
          >
            {FAB_LIBRARY_FILTERS.map((key) => {
              const active = filter === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(key)}
                  className={cn(
                    'cursor-pointer rounded-md border p-3 text-left transition-colors',
                    active
                      ? 'border-accent-500 bg-surface-900/70'
                      : 'border-surface-800/60 bg-surface-900/40 hover:border-surface-700',
                  )}
                >
                  <span className="flex items-center gap-2 cap-11 uppercase tracking-wide text-surface-400">
                    <StatusDot status={key} />
                    {FILTER_LABEL[key]}
                  </span>
                  <span className="mt-3 block font-mono cap-23 font-semibold tabular-nums text-surface-50">
                    {formatCount(counts[key])}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-5 flex items-center gap-3">
            <div className="relative w-full max-w-sm">
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-surface-500"
                aria-hidden
              />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search titles, sellers, folders"
                aria-label="Search the Fab library"
                className="pl-8"
              />
            </div>
            <p className="ml-auto font-mono cap-11 tabular-nums text-surface-400">
              {formatCount(list.data?.total ?? 0)} shown
            </p>
          </div>

          {list.isError ? (
            <p className="mt-6 cap-12 text-danger-500">{list.error.message}</p>
          ) : (
            <ul className="mt-3 divide-y divide-surface-800/60 overflow-hidden rounded-md border border-surface-800/60">
              {rows.map((row) => (
                <li key={row.listing_uid} className="flex min-w-0 items-center gap-3 px-3 py-2">
                  {row.thumbnail ? (
                    <img
                      src={row.thumbnail}
                      alt=""
                      loading="lazy"
                      className="h-10 w-16 shrink-0 rounded-sm bg-surface-900 object-cover"
                    />
                  ) : (
                    <span className="h-10 w-16 shrink-0 rounded-sm bg-surface-900" aria-hidden />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate cap-14 font-medium text-surface-100" title={row.title}>
                      {row.title}
                    </p>
                    <p className="mt-1.5 truncate cap-11 text-surface-500">
                      {[row.seller, typeLabel(row.listing_type), engineRange(row.engine_versions)]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <div className="flex w-[300px] shrink-0 flex-col items-start gap-1.5">
                    <StatusBadge status={row.status} />
                    {row.status !== 'fab-only' && row.asset_name ? (
                      <button
                        type="button"
                        onClick={() => row.local_path && void openFolder(row.local_path)}
                        disabled={!row.local_path}
                        title={`${row.match_kind ? `${MATCH_WHY[row.match_kind] ?? row.match_kind}. ` : ''}${row.local_path ?? ''}`}
                        className="flex max-w-full cursor-pointer items-center gap-1 truncate cap-11 text-surface-400 hover:text-surface-200 disabled:cursor-default"
                      >
                        <FolderOpen size={12} className="shrink-0" aria-hidden />
                        <span className="truncate">{row.asset_name}</span>
                        {row.status === 'maybe' && row.match_score !== null ? (
                          <span className="shrink-0 font-mono tabular-nums text-surface-500">
                            {row.match_score.toFixed(2)}
                          </span>
                        ) : null}
                      </button>
                    ) : null}
                  </div>
                  {row.fab_url ? (
                    <button
                      type="button"
                      onClick={() => void window.omnidex?.shell?.openExternal(row.fab_url ?? '')}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-surface-400 transition-colors hover:bg-surface-900 hover:text-surface-200"
                      aria-label={`Open ${row.title} on Fab`}
                      title="Open on Fab"
                    >
                      <ExternalLink size={14} aria-hidden />
                    </button>
                  ) : (
                    <span className="w-7 shrink-0" aria-hidden />
                  )}
                </li>
              ))}
              {list.isSuccess && rows.length === 0 ? (
                <li className="px-3 py-6 text-center cap-12 text-surface-400">
                  Nothing here matches.
                </li>
              ) : null}
            </ul>
          )}
          {(list.data?.total ?? 0) > rows.length ? (
            <p className="mt-2 cap-11 text-surface-500">
              Showing the first {formatCount(rows.length)} of {formatCount(list.data?.total ?? 0)}.
              Search to narrow it.
            </p>
          ) : null}
          <p className="mt-4 cap-11-prose text-surface-500">
            "On this PC" means a scanned folder carries the listing's Fab id or the same name.
            "Maybe" is a similar folder name only, so check it before relying on it.
          </p>
        </>
      )}
    </div>
  );
}

function StatusDot({ status }: { readonly status: FabLibraryFilter }) {
  if (status === 'all') return <span className="h-2 w-2 rounded-full bg-surface-500" aria-hidden />;
  return (
    <span
      aria-hidden
      className={cn(
        'h-2 w-2 rounded-full',
        status === 'local' && 'bg-success-500',
        status === 'maybe' && 'bg-warning-500',
        status === 'fab-only' && 'border border-surface-500',
      )}
    />
  );
}

function StatusBadge({ status }: { readonly status: 'local' | 'maybe' | 'fab-only' }) {
  if (status === 'local') return <Badge variant="success">On this PC</Badge>;
  if (status === 'maybe') return <Badge variant="warning">Maybe on this PC</Badge>;
  return <Badge variant="outline">On Fab · not downloaded</Badge>;
}
