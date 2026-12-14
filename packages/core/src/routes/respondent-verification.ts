import {
  PredefinedScope,
  respondentSessionVerificationRequestGuard,
  respondentSessionVerificationResponseGuard,
  respondentUserStatusResponseGuard,
} from '@logto/schemas';
import { number, object, record, string } from 'zod';

import RequestError from '#src/errors/RequestError/index.js';
import { requireManagementScopes } from '#src/middleware/koa-auth/management-scopes.js';
import koaGuard from '#src/middleware/koa-guard.js';
import assertThat from '#src/utils/assert-that.js';

import type { ManagementApiRouter, RouterInitArgs } from './types.js';

const userIdParametersGuard = object({ userId: string().min(1) });

const respondentSessionIdentityGuard = object({
  authorizations: record(string(), object({ sid: string().optional() })).optional(),
});

const respondentSessionAssuranceGuard = object({
  loginTs: number().int().nonnegative().max(9_999_999_999),
  amr: string().min(1).max(64).array().max(16),
});

const toIsoString = (timestamp: number) => new Date(timestamp).toISOString();

const getSessionAssurance = (
  sessions: ReadonlyArray<{ payload: unknown }>,
  clientId: string,
  sid: string
) => {
  const matchingSessions = sessions.filter(({ payload }) => {
    const result = respondentSessionIdentityGuard.safeParse(payload);

    return result.success && result.data.authorizations?.[clientId]?.sid === sid;
  });
  const [session] = matchingSessions;

  if (matchingSessions.length !== 1 || !session) {
    return;
  }

  const result = respondentSessionAssuranceGuard.safeParse(session.payload);

  return result.success ? { amr: result.data.amr, authTime: result.data.loginTs } : undefined;
};

export default function respondentVerificationRoutes<T extends ManagementApiRouter>(
  ...[router, { queries }]: RouterInitArgs<T>
) {
  router.get(
    '/users/:userId/status',
    koaGuard({
      params: userIdParametersGuard,
      response: respondentUserStatusResponseGuard,
      status: [200, 403, 404],
    }),
    requireManagementScopes(PredefinedScope.UsersReadStatus),
    async (ctx) => {
      const user = await queries.users.findUserStatusById(ctx.guard.params.userId);

      assertThat(user, new RequestError({ code: 'entity.not_found', status: 404 }));

      ctx.set('Cache-Control', 'no-store');
      ctx.body = {
        contractVersion: 1,
        id: user.id,
        status: user.isSuspended ? 'suspended' : 'active',
      };
    }
  );

  router.post(
    '/users/:userId/session-verifications',
    koaGuard({
      params: userIdParametersGuard,
      body: respondentSessionVerificationRequestGuard,
      response: respondentSessionVerificationResponseGuard,
      status: [200, 403],
    }),
    requireManagementScopes(PredefinedScope.SessionsRead),
    async (ctx) => {
      const { userId } = ctx.guard.params;
      const { clientId, sid, maxInactivitySeconds } = ctx.guard.body;

      const user = await queries.users.findUserStatusById(userId);
      const sessionResult = await queries.oidcSessionExtensions.findExactSessionActivity(
        userId,
        clientId,
        sid
      );
      const result =
        user && !user.isSuspended
          ? sessionResult
          : { state: 'not_found' as const, evaluatedAt: sessionResult.evaluatedAt };
      const { evaluatedAt } = result;

      ctx.set('Cache-Control', 'no-store');

      if (result.state === 'found') {
        const { sessionExpiresAt, lastActiveAt } = result.session;
        const inactivityMilliseconds = evaluatedAt - lastActiveAt;

        if (
          inactivityMilliseconds >= 0 &&
          inactivityMilliseconds <= maxInactivitySeconds * 1000 &&
          sessionExpiresAt > evaluatedAt
        ) {
          const assurance = getSessionAssurance(
            await queries.oidcSessionExtensions.findUserActiveSessionsWithExtensions(userId),
            clientId,
            sid
          );

          ctx.body = {
            contractVersion: 1,
            valid: true,
            evaluatedAt: toIsoString(evaluatedAt),
            sessionExpiresAt: toIsoString(sessionExpiresAt),
            lastActiveAt: toIsoString(lastActiveAt),
            inactivitySeconds: Math.floor(inactivityMilliseconds / 1000),
            maxInactivitySeconds,
            ...(assurance && { amr: assurance.amr, authTime: assurance.authTime }),
          };
          return;
        }
      }

      ctx.body = {
        contractVersion: 1,
        valid: false,
        reason: 'not_active',
        evaluatedAt: toIsoString(evaluatedAt),
        maxInactivitySeconds,
      };
    }
  );
}
