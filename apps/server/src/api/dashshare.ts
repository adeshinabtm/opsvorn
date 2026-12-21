// Dashboard sharing API: version history and restore (also of deleted dashboards), share links and
// embeds, the organization's sharing policy, scheduled reports and graph snapshots. The public pages
// and their API live at the root (`/share/...`, see dashshare/public.ts).
import { z } from 'zod';
import { requireRole } from '../auth';
import { bulkRevoke, createLink, deleteLink, getPolicy, linkViews, listLinks, loadLink, revokeLinks, rotateLink, savePolicy, sharedDashboardIds, updateLink } from '../dashshare/links';
import { registerPublicShareRoutes } from '../dashshare/public';
import { createReport, deleteReport, listDeliveries, listReports, loadReport, sendReportNow, updateReport } from '../dashshare/reports';
import { createSnapshot, deleteSnapshots, listSnapshots, registerSnapshotRoute } from '../dashshare/snapshots';
import { diffVersion, getVersion, listDeleted, listVersions, requireDashboard, restoreDeleted, restoreVersion } from '../dashshare/versions';
import { SHARE_KINDS, SHARE_MODES, SHARE_STATUSES } from '../shared/dashshare';
import { clampInt, parse, pid, zId, type Routes } from './helpers';

const versionParams = z.object({ id: zId, version: z.coerce.number().int().positive() });
const linkParams = z.object({ linkId: zId });
const reportParams = z.object({ reportId: zId });
const snapshotParams = z.object({ snapshotId: zId });

const linkQuery = z.object({
  dashboardId: zId.optional(),
  status: z.enum(SHARE_STATUSES).optional(),
  kind: z.enum(SHARE_KINDS).optional(),
  mode: z.enum(SHARE_MODES).optional(),
  q: z.string().trim().max(200).optional(),
});

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const dashshareRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ---- version history
  app.get('/dashboards/:id/versions', viewer, async (req) => {
    const id = pid(req);
    await requireDashboard(ctx, id);
    return listVersions(ctx, id);
  });
  app.get('/dashboards/:id/versions/:version', viewer, async (req) => {
    const p = parse(versionParams, req.params);
    return getVersion(ctx, p.id, p.version);
  });
  app.get('/dashboards/:id/versions/:version/diff', viewer, async (req) => {
    const p = parse(versionParams, req.params);
    const q = parse(z.object({ against: z.string().regex(/^(current|previous|\d{1,9})$/).optional() }), req.query);
    return diffVersion(ctx, p.id, p.version, q.against);
  });
  app.post('/dashboards/:id/versions/:version/restore', responder, async (req) => {
    const p = parse(versionParams, req.params);
    return restoreVersion(ctx, req, p.id, p.version);
  });

  // ---- deleted dashboards
  app.get('/dashboards/deleted', viewer, async () => listDeleted(ctx));
  app.post('/dashboards/deleted/:id/restore', responder, async (req) => restoreDeleted(ctx, req, pid(req)));

  // ---- share links and embeds
  app.get('/dashboards/sharing-policy', viewer, async () => getPolicy(ctx));
  app.put('/dashboards/sharing-policy', admin, async (req) => savePolicy(ctx, req, req.body));
  app.get('/dashboards/shared-ids', viewer, async () => sharedDashboardIds(ctx));
  app.get('/dashboards/share-links', viewer, async (req) => listLinks(ctx, parse(linkQuery, req.query)));
  app.post('/dashboards/share-links/bulk-revoke', responder, async (req) => ({ revoked: await bulkRevoke(ctx, req, req.body) }));
  app.get('/dashboards/share-links/:linkId', viewer, async (req) => loadLink(ctx, parse(linkParams, req.params).linkId));
  app.patch('/dashboards/share-links/:linkId', responder, async (req) => updateLink(ctx, req, parse(linkParams, req.params).linkId, req.body));
  app.delete('/dashboards/share-links/:linkId', responder, async (req, reply) => {
    await deleteLink(ctx, req, parse(linkParams, req.params).linkId);
    return reply.code(204).send();
  });
  app.post('/dashboards/share-links/:linkId/rotate', responder, async (req) => rotateLink(ctx, req, parse(linkParams, req.params).linkId));
  app.post('/dashboards/share-links/:linkId/revoke', responder, async (req) => {
    const { linkId } = parse(linkParams, req.params);
    await revokeLinks(ctx, req, [linkId]);
    return loadLink(ctx, linkId);
  });
  // The view log names invited viewers: for those who manage links.
  app.get('/dashboards/share-links/:linkId/views', responder, async (req) => linkViews(ctx, parse(linkParams, req.params).linkId));
  app.get('/dashboards/:id/share-links', viewer, async (req) => {
    const id = pid(req);
    await requireDashboard(ctx, id);
    return listLinks(ctx, { dashboardId: id });
  });
  app.post('/dashboards/:id/share-links', responder, async (req) => createLink(ctx, req, pid(req), req.body));

  // ---- scheduled reports
  app.get('/dashboards/reports', viewer, async (req) => listReports(ctx, parse(z.object({ dashboardId: zId.optional() }), req.query)));
  app.post('/dashboards/reports', responder, async (req) => createReport(ctx, req, req.body));
  app.get('/dashboards/reports/:reportId', viewer, async (req) => loadReport(ctx, parse(reportParams, req.params).reportId));
  app.patch('/dashboards/reports/:reportId', responder, async (req) => updateReport(ctx, req, parse(reportParams, req.params).reportId, req.body));
  app.delete('/dashboards/reports/:reportId', responder, async (req, reply) => {
    await deleteReport(ctx, req, parse(reportParams, req.params).reportId);
    return reply.code(204).send();
  });
  app.post('/dashboards/reports/:reportId/send', responder, async (req) => sendReportNow(ctx, req, parse(reportParams, req.params).reportId));
  app.get('/dashboards/reports/:reportId/deliveries', viewer, async (req) => {
    const q = req.query as { limit?: unknown };
    return listDeliveries(ctx, parse(reportParams, req.params).reportId, clampInt(q.limit, 50, 1, 200));
  });

  // ---- graph snapshots
  app.get('/dashboards/snapshots', viewer, async (req) => {
    const q = parse(z.object({ dashboardId: zId.optional(), source: z.enum(['snapshot', 'report']).optional(), limit: z.unknown().optional() }), req.query);
    return listSnapshots(ctx, { dashboardId: q.dashboardId, source: q.source, limit: clampInt(q.limit, 100, 1, 500) });
  });
  app.delete('/dashboards/snapshots/:snapshotId', responder, async (req, reply) => {
    await deleteSnapshots(ctx, req, [parse(snapshotParams, req.params).snapshotId]);
    return reply.code(204).send();
  });
  app.post('/dashboards/:id/snapshots', responder, async (req) => createSnapshot(ctx, req, pid(req), req.body));
};

/** Root-level routes: the public share page and API (`/share/...`), authorised by the link token only. */
export const dashshareRootRoutes: Routes = (app, { ctx }) => {
  registerPublicShareRoutes(app, ctx);
  registerSnapshotRoute(app, ctx);
};
