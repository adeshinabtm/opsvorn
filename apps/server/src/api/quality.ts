import type { Routes } from './helpers';

// Stubs owned by the quality team, already registered in api/index.ts: replace their bodies, keep the names.

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const qualityRoutes: Routes = () => {};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const qualityRootRoutes: Routes = () => {};
