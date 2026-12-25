import { z } from 'zod';
import { openDatabase } from '../../db';
import { fabLibrarySummary, listFabLibrary } from '../../db/repos/fab-library';
import { enrichFab, exchangeEpicAuthCode, parseAuthorizationCode } from '../../fab/enrich';
import { importFabLibraryFile } from '../../fab/library';
import { defaultVaultPath, isWatching, start, stop } from '../../fab/watcher';
import { publicProcedure, router } from '../init';

/**
 * FAB action router. `enrich` delegates to the Step A service in
 * `fab/enrich.ts`; the watch procedures call `fab/watcher.ts` directly (already
 * clean service functions). No logic is reimplemented here.
 *
 * `enrich` intentionally omits `promptAuthCode`: interactive stdin re-auth is
 * impossible from the renderer, so stale credentials throw `FabAuthRequiredError`
 * (carrying the Epic redirect URL). electron-trpc's v11 error fallback drops
 * custom error `data`, so the URL can't ride the error channel — instead we
 * catch it here and fold it into a normal `reauthRequired` result the renderer
 * branches on. The CLI keeps its own stdin-backed prompt and never hits this.
 */
export const fabRouter = router({
  /** Enrich assets from the FAB library. Optional token/account overrides. */
  enrich: publicProcedure
    .input(
      z.object({ fabToken: z.string().optional(), fabAccount: z.string().optional() }).optional(),
    )
    .mutation(async ({ input }) => {
      try {
        return await enrichFab(input);
      } catch (e) {
        // Duck-typed on `name` + `redirectUrl` to stay decoupled from the error
        // class (and robust across the electron-trpc boundary).
        if (
          e &&
          typeof e === 'object' &&
          (e as { name?: string }).name === 'FabAuthRequiredError'
        ) {
          return {
            libraryItems: 0,
            updated: 0,
            unmatched: 0,
            reauthRequired: true,
            redirectUrl: (e as { redirectUrl?: string }).redirectUrl,
          };
        }
        throw e;
      }
    }),

  /**
   * Finish an Epic sign-in from the renderer: the user signed in at the
   * `redirectUrl` that `enrich` returned and pasted what Epic showed. Accepts
   * the whole JSON page or just the code. Saves the login on success.
   */
  connect: publicProcedure
    .input(z.object({ pasted: z.string().max(10_000) }))
    .mutation(async ({ input }) => {
      const code = parseAuthorizationCode(input.pasted);
      if (!code && /"authorizationCode"\s*:\s*null/.test(input.pasted)) {
        return {
          ok: false as const,
          message:
            'Epic showed no code, which usually means that browser is not signed in. Sign in at epicgames.com in the same browser, then open the sign-in link again.',
        };
      }
      if (!code) {
        return {
          ok: false as const,
          message:
            'No authorization code found. Paste the "authorizationCode" value Epic shows after you sign in.',
        };
      }
      return exchangeEpicAuthCode(code);
    }),

  /** Counts for the Fab account library: on this PC, maybe, Fab only. */
  librarySummary: publicProcedure.query(() => fabLibrarySummary(openDatabase())),

  /** The Fab account library beside the scanned packs, filtered and paged. */
  library: publicProcedure
    .input(
      z.object({
        status: z.enum(['local', 'maybe', 'fab-only']).nullable().optional(),
        search: z.string().max(200).nullable().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    )
    .query(({ input }) => listFabLibrary(openDatabase(), input)),

  /**
   * Import a Fab library list exported from the Unreal editor's Fab plugin
   * (`SearchFabMyLibrary` pages saved as one JSON array). For people whose
   * Omnidex Epic sign-in is not set up. Errors come back in the result
   * because electron-trpc drops custom error data.
   */
  importLibraryFile: publicProcedure
    .input(z.object({ path: z.string().min(1).max(4096) }))
    .mutation(async ({ input }) => {
      try {
        return { ok: true as const, ...(await importFabLibraryFile(openDatabase(), input.path)) };
      } catch (e) {
        return { ok: false as const, message: (e as Error).message };
      }
    }),

  /** Start watching the FAB vault (defaults to `defaultVaultPath()`). */
  startWatch: publicProcedure.input(z.string().optional()).mutation(({ input }) => start(input)),

  /** Stop watching the FAB vault. */
  stopWatch: publicProcedure.mutation(async () => {
    await stop();
    return true;
  }),

  /** Current watch state (`{ watching, root }`). */
  isWatching: publicProcedure.query(() => isWatching()),

  /** The default FAB vault path for this platform. */
  defaultVaultPath: publicProcedure.query(() => defaultVaultPath()),
});
