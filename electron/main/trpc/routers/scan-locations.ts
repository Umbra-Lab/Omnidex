import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { openDatabase } from '../../db';
import { scanLocationsRepo } from '../../db/repos';
import { scanLocationsChanged } from '../../scan-location-events';
import { stopLocation } from '../../scanner/pipeline';
import { publicProcedure, router } from '../init';
import { idSchema, scanLocationInputSchema, scanLocationUpdateSchema } from '../schemas';

/** Refuse a second location on a folder that already has one. */
function assertFolderFree(path: string, exceptId?: number): void {
  const existing = scanLocationsRepo.findScanLocationAtPath(openDatabase(), path, exceptId);
  if (existing) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: `That folder is already in your library as "${existing.name}".`,
    });
  }
}

export const scanLocationsRouter = router({
  list: publicProcedure.query(() => scanLocationsRepo.listScanLocations(openDatabase())),

  // Per-location asset count, bytes on disk, and last-scanned stamp. Kept off
  // `list` because it aggregates the whole `assets` table — the folder rows
  // render immediately and fill these in when the aggregate lands.
  stats: publicProcedure.query(() => scanLocationsRepo.listScanLocationStats(openDatabase())),

  get: publicProcedure
    .input(idSchema)
    .query(({ input }) => scanLocationsRepo.getScanLocation(openDatabase(), input)),

  create: publicProcedure.input(scanLocationInputSchema).mutation(({ input }) => {
    assertFolderFree(input.path);
    const id = scanLocationsRepo.createScanLocation(openDatabase(), input);
    scanLocationsChanged();
    return id;
  }),

  setActive: publicProcedure
    .input(z.object({ id: idSchema, is_active: z.boolean() }))
    .mutation(({ input }) => {
      scanLocationsRepo.updateScanLocationActive(openDatabase(), input.id, input.is_active);
      scanLocationsChanged();
      return true;
    }),

  // Partial edit (name/path/active/recursive/extensions/description/content
  // format). Only the provided fields are written. Changing content_format takes
  // effect on the location's next scan, which restamps every asset under it.
  // Invalidate scanLocations.list on the renderer.
  update: publicProcedure.input(scanLocationUpdateSchema).mutation(({ input }) => {
    const { id, ...fields } = input;
    const current = scanLocationsRepo.getScanLocation(openDatabase(), id);
    if (
      (current?.scan_mode === 'dcc' || current?.scan_mode === 'unity') &&
      fields.content_format != null
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'DCC and Unity locations cannot be Learn locations',
      });
    }
    // Only a real move is checked, so a library that already has two
    // locations on one folder can still rename or pause them.
    if (
      fields.path != null &&
      (current == null ||
        scanLocationsRepo.folderKey(fields.path) !== scanLocationsRepo.folderKey(current.path))
    ) {
      assertFolderFree(fields.path, id);
    }
    scanLocationsRepo.updateScanLocationFull(openDatabase(), id, fields);
    scanLocationsChanged();
    return true;
  }),

  // Counts for the remove-folder confirm: deleting a location cascades to its
  // assets and every note, tag, favourite and collection entry on them.
  removalImpact: publicProcedure
    .input(idSchema)
    .query(({ input }) => scanLocationsRepo.getScanLocationRemovalImpact(openDatabase(), input)),

  delete: publicProcedure.input(idSchema).mutation(({ input }) => {
    // Stop this location's scan and thumbnail extraction first; see stopLocation.
    stopLocation(input);
    scanLocationsRepo.deleteScanLocation(openDatabase(), input);
    scanLocationsChanged();
    return true;
  }),
});
