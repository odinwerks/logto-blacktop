import type Router from 'koa-router';

import type { WithInteractionDetailsContext } from '#src/middleware/koa-interaction-details.js';
import koaInteractionDetails from '#src/middleware/koa-interaction-details.js';

import type { AnonymousRouter, RouterInitArgs } from '../types.js';

import consentRoutes from './consent/index.js';

type RouterContext<T> = T extends Router<unknown, infer Context> ? Context : never;

/**
 * Retired legacy `/api/interaction` surface, reduced to the consent endpoints.
 *
 * The sign-in experience (`packages/experience/src/apis/consent.ts`) still calls
 * `GET /api/interaction/consent` and `POST /api/interaction/consent` for third-party and CIMD
 * clients, so those two routes stay mounted. Every other legacy interaction route is no longer
 * mounted and answers 404.
 *
 * `koaAuditLog` is intentionally not applied. The consent routes, the `koaAppAccessControl`
 * middleware and the session/consent libraries they call never invoke `createLog`, so there is
 * no audit entry to collect.
 */
export default function legacyConsentRoutes<T extends AnonymousRouter>(
  ...[anonymousRouter, tenant]: RouterInitArgs<T>
) {
  const { provider } = tenant;
  const router =
    // @ts-expect-error for good koa types
    // eslint-disable-next-line no-restricted-syntax
    (anonymousRouter as Router<unknown, WithInteractionDetailsContext<RouterContext<T>>>).use(
      koaInteractionDetails(provider)
    );

  consentRoutes(router, tenant);
}
