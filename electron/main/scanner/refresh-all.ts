import { openDatabase } from '../db';
import { type ActionProgress, emitProgress } from '../progress/bus';
import { cancelScan, isScanRunning, joinScan, startScan } from './pipeline';

/**
 * Refresh-all-scans service.
 *
 * Relocated from `index.ts`'s `runRefreshAndQuit` body (minus `app.exit`) so
 * the sweep is callable from both the CLI and tRPC. Reuses `startScan` /
 * `cancelScan` from `pipeline.ts` — scanning is NOT reimplemented here, only
 * the per-location orchestration loop.
 *
 * BOTH entry points here (`refreshAllScans` and `refreshOneScan`) publish
 * `refresh-scans` `ActionProgress` events to the shared `progressBus`, which is
 * what the renderer's `ScanProgressPanel` (via `trpc.progress.onProgress`) and
 * the CLI logger consume. `startScan` ALSO emits the legacy
 * `webContents.send('scan-progress')` channel internally, but the renderer no
 * longer listens to it — it stays live only for the `omnidex:scanner:start`
 * Electron-IPC smoke path exercised by `tests/electron-real-scan.spec.ts`.
 */

export interface RefreshOptions {
  /** Direct progress sink (testable). Defaults to the shared `progressBus`. */
  onProgress?: (p: ActionProgress) => void;
  /** Cancel the whole sweep; also aborts the in-flight location's scan. */
  signal?: AbortSignal;
}

export interface RefreshPerLocation {
  id: number;
  name: string;
  status: string;
  processed: number;
  total: number;
  error?: string;
}

export interface RefreshResult {
  locations: number;
  succeeded: number;
  failed: number;
  /** Removed or switched off after the sweep started; neither scanned nor failed. */
  skipped: number;
  perLocation: RefreshPerLocation[];
}

let currentSweep: Promise<RefreshResult> | null = null;

/**
 * Sweep every active location, one at a time. Single-flight: a call while a
 * sweep runs joins it (and gets its result) rather than starting a second one.
 * Two sweeps used to race each other — "Scan all" in Settings plus "Refresh
 * library" in the palette — and each reported the folders the other was
 * scanning as failed, and emitted its own start and done to the progress panel.
 * A joining caller's `signal` and `onProgress` are not attached; only the CLI
 * passes them, and it runs in its own process.
 */
export function refreshAllScans(opts: RefreshOptions = {}): Promise<RefreshResult> {
  if (currentSweep) return currentSweep;
  const sweep = runSweep(opts).finally(() => {
    currentSweep = null;
  });
  currentSweep = sweep;
  return sweep;
}

async function runSweep(opts: RefreshOptions): Promise<RefreshResult> {
  const emit = opts.onProgress ?? emitProgress;
  const db = openDatabase();
  const rows = db
    .prepare('SELECT id, name, path FROM scan_locations WHERE id > 0 AND is_active = 1 ORDER BY id')
    .all() as { id: number; name: string; path: string }[];

  const total = rows.length;
  const perLocation: RefreshPerLocation[] = [];
  let succeeded = 0;
  let failed = 0;

  emit({
    action: 'refresh-scans',
    phase: 'start',
    processed: 0,
    total,
    currentName: null,
    message: `${total} active filesystem location(s) queued`,
  });

  // Abort cancels the location being scanned now, not only the ones queued
  // after it; the check at the top of the loop then stops the sweep. Every
  // startScan failure is caught inside the loop, so the listener is always
  // removed below.
  let inFlight: number | null = null;
  const onAbort = () => {
    if (inFlight != null) cancelScan(inFlight);
  };
  opts.signal?.addEventListener('abort', onAbort);

  // The list is read once, but a sweep can run for a long time. A folder
  // removed or switched off while an earlier one scanned is skipped rather
  // than scanned (switched off) or reported as failed (removed: "not found").
  const stillActive = db.prepare('SELECT 1 FROM scan_locations WHERE id = ? AND is_active = 1');
  let skipped = 0;
  const recordSkip = (r: { id: number; name: string }, i: number) => {
    skipped += 1;
    perLocation.push({ id: r.id, name: r.name, status: 'Skipped', processed: 0, total: 0 });
    emit({
      action: 'refresh-scans',
      phase: 'progress',
      processed: i + 1,
      total,
      currentName: r.name,
      locationId: r.id,
      message: `SKIP [${r.id}] ${r.name}: removed or switched off during the sweep`,
    });
  };

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (!r) continue;
    if (opts.signal?.aborted) break;

    if (stillActive.get(r.id) == null) {
      recordSkip(r, i);
      continue;
    }

    emit({
      action: 'refresh-scans',
      phase: 'progress',
      processed: i,
      total,
      currentName: r.name,
      locationId: r.id,
      message: `-> [${r.id}] ${r.name}: ${r.path}`,
    });

    inFlight = r.id;
    try {
      // A folder already being scanned (a "Scan now" on it, say) is waited
      // on for its real result; startScan would answer "already running" at
      // once, which the check below counted as a failure.
      const result = await (joinScan(r.id) ?? startScan(r.id));
      if (!result.completed_successfully || result.error) {
        throw new Error(result.error ?? 'Scan did not complete');
      }
      succeeded += 1;
      perLocation.push({
        id: r.id,
        name: r.name,
        status: result.status,
        processed: result.processed_items,
        total: result.total_items,
      });
      emit({
        action: 'refresh-scans',
        phase: 'progress',
        processed: i + 1,
        total,
        currentName: r.name,
        locationId: r.id,
        newAssets: result.new_assets_count ?? undefined,
        existingAssets: result.existing_assets_count ?? undefined,
        message: `OK [${r.id}] ${r.name} — phase=${result.status} processed=${result.processed_items}/${result.total_items}`,
      });
    } catch (e) {
      // Removed or switched off while it was the one scanning: stopLocation
      // ends its scan unfinished, which is not a failure either.
      if (stillActive.get(r.id) == null) {
        recordSkip(r, i);
        continue;
      }
      failed += 1;
      const message = (e as Error).message;
      perLocation.push({
        id: r.id,
        name: r.name,
        status: 'Error',
        processed: 0,
        total: 0,
        error: message,
      });
      emit({
        action: 'refresh-scans',
        phase: 'error',
        processed: i + 1,
        total,
        currentName: r.name,
        locationId: r.id,
        failed,
        message: `FAIL [${r.id}] ${r.name}: ${message}`,
      });
    }
  }
  inFlight = null;
  opts.signal?.removeEventListener('abort', onAbort);

  emit({
    action: 'refresh-scans',
    phase: 'done',
    processed: total,
    total,
    currentName: null,
    failed,
    message: 'complete',
  });

  return { locations: total, succeeded, failed, skipped, perLocation };
}

/**
 * Single-location refresh ("Scan now" / first-folder onboarding scan).
 *
 * Publishes the same `refresh-scans` `ActionProgress` lifecycle to the shared
 * `progressBus` that `refreshAllScans` emits per location, so the renderer's
 * `ScanProgressPanel` (via `useActionProgress` / `trpc.progress.onProgress`)
 * shows single-location progress through the SAME transport as a full sweep.
 * This is what lets the panel drop its legacy `webContents.send('scan-progress')`
 * `useIpcEvent` fallback. `startScan` still walks/upserts the location; this
 * wrapper only adds the bus events around it (total=1, the one location).
 */
export async function refreshOneScan(
  locationId: number,
  opts: RefreshOptions = {},
): Promise<ReturnType<typeof startScan>> {
  if (isScanRunning(locationId)) return startScan(locationId);

  const emit = opts.onProgress ?? emitProgress;

  emit({
    action: 'refresh-scans',
    phase: 'start',
    processed: 0,
    total: 1,
    currentName: null,
    locationId,
    message: `1 filesystem location queued`,
  });

  try {
    const result = await startScan(locationId);
    const completed = result.completed_successfully && !result.error;
    emit({
      action: 'refresh-scans',
      phase: completed ? 'done' : 'error',
      processed: 1,
      total: 1,
      currentName: result.location_name,
      locationId,
      newAssets: result.new_assets_count ?? undefined,
      existingAssets: result.existing_assets_count ?? undefined,
      failed: completed ? undefined : 1,
      message: completed
        ? `OK [${locationId}] ${result.location_name ?? locationId} — phase=${result.status} processed=${result.processed_items}/${result.total_items}`
        : `FAIL [${locationId}]: ${result.error ?? 'Scan did not complete'}`,
    });
    return result;
  } catch (e) {
    const message = (e as Error).message;
    emit({
      action: 'refresh-scans',
      phase: 'error',
      processed: 1,
      total: 1,
      currentName: null,
      locationId,
      failed: 1,
      message: `FAIL [${locationId}]: ${message}`,
    });
    throw e;
  }
}

export { cancelScan } from './pipeline';
