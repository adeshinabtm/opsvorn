import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest } from '../lib/util';
import { workloadOverview } from '../security/workload/overview';
import { parse, type Routes } from './helpers';

const DAY = 86_400_000;
const zRange = z.object({ from: z.coerce.number().int().min(0), to: z.coerce.number().int().min(0) });

/** What the agent sees programs do on machines and in containers. The events themselves are logs with source:workload. */
export const workloadRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };

  app.get('/workload/overview', viewer, async (req) => {
    const { from, to } = parse(zRange, req.query);
    if (to <= from) throw badRequest('The end of the time range must be after its start.');
    if (to - from > 31 * DAY) throw badRequest('Choose a time range of at most 31 days.');
    return workloadOverview(ctx, { from, to });
  });
};

/** The agent sends its events to the log intake, so there is nothing at the root. */
export const workloadRootRoutes: Routes = () => {};
