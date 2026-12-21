import type { Routes } from './helpers';
import { auditRoutes } from '../platform/routes/audit';
import { accessRoutes } from '../platform/routes/access';
import { identityRoutes, oidcCallbackRoutes } from '../platform/routes/identity';
import { teamRoutes } from '../platform/routes/teams';
import { accessReviewRoutes } from '../platform/routes/access-review';
import { scimRoutes } from '../platform/scim';

/** Teams, roles and service accounts, authentication settings (SSO, SCIM, 2FA policy), audit and the access review under /api/v1. */
export const platformRoutes: Routes = async (app, deps) => {
  await teamRoutes(app, deps);
  await accessRoutes(app, deps);
  await identityRoutes(app, deps);
  await auditRoutes(app, deps);
  await accessReviewRoutes(app, deps);
};

/** The OpenID Connect redirect URI and the SCIM 2.0 API (/scim/v2, bearer-token auth). */
export const platformRootRoutes: Routes = async (app, deps) => {
  await oidcCallbackRoutes(app, deps);
  await app.register(async (scope) => scimRoutes(scope, deps), { prefix: '/scim/v2' });
};
