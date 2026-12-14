import { UserScope } from '@logto/core-kit';
import { AccountCenterControlValue, SessionGrantRevokeTarget } from '@logto/schemas';
import { pickDefault } from '@logto/shared/esm';
import { Provider } from 'oidc-provider';
import Sinon from 'sinon';

import { mockUser, mockUserTotpMfaVerification } from '#src/__mocks__/index.js';
import { markSecondFactorVerified } from '#src/middleware/koa-auth/authentication-context.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const provider = new Provider('https://logto.test');

const findUserById = jest.fn(async () => mockUser);
const mockedQueries = {
  users: {
    findUserById,
  },
} satisfies Partial2<Queries>;

const findUserActiveSessionsWithExtensions = jest.fn(async () => []);
const revokeSessionAssociatedGrants = jest.fn(async () => {});
const mockedLibraries = {
  session: {
    findUserActiveSessionsWithExtensions,
    revokeSessionAssociatedGrants,
  },
};

const accountSessionRoutes = await pickDefault(import('./sessions.js'));

describe('account session routes', () => {
  const tenantContext = new MockTenant(provider, mockedQueries, undefined, mockedLibraries);

  const buildAccountRequest = ({
    identityVerified = true,
    secondFactorVerified = false,
  }: {
    identityVerified?: boolean;
    secondFactorVerified?: boolean;
  } = {}) =>
    createRequester({
      middlewares: [koaI18next(), koaErrorHandler()],
      authedRoutes: [
        (router) => {
          router.use(async (ctx, next) => {
            ctx.auth = {
              ...ctx.auth,
              id: mockUser.id,
              identityVerified,
              isFirstPartyClient: true,
              scopes: new Set([UserScope.Sessions]),
              sessionUid: 'current-session',
            };
            if (secondFactorVerified) {
              markSecondFactorVerified(ctx.auth);
            }
            ctx.accountCenter = {
              enabled: true,
              fields: {
                session: AccountCenterControlValue.Edit,
              },
            };

            return next();
          });
        },
        accountSessionRoutes as never,
      ],
      tenantContext,
    });

  afterEach(() => {
    jest.clearAllMocks();
    Sinon.restore();
  });

  describe('GET /my-account/sessions', () => {
    it('allows listing sessions with first-factor verification only', async () => {
      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).get('/my-account/sessions');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ sessions: [] });
      expect(findUserById).not.toHaveBeenCalled();
    });

    it('rejects listing sessions without identity verification', async () => {
      const response = await buildAccountRequest({
        identityVerified: false,
        secondFactorVerified: false,
      }).get('/my-account/sessions');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    });
  });

  describe('DELETE /my-account/sessions/:sessionId', () => {
    it('allows revoking a session with 1FA when the user has no MFA enrolled', async () => {
      const destroy = jest.fn(async () => {});
      Sinon.stub(provider.Session, 'findByUid').resolves({
        accountId: mockUser.id,
        authorizations: {},
        destroy,
      } as never);

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/sessions/session-1');

      expect(response.status).toBe(204);
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('defaults to revoking all associated grants before destroying the session', async () => {
      const destroy = jest.fn(async () => {});
      Sinon.stub(provider.Session, 'findByUid').resolves({
        accountId: mockUser.id,
        authorizations: { client: { grantId: 'grant-id' } },
        destroy,
      } as never);

      const response = await buildAccountRequest().delete('/my-account/sessions/session-1');

      expect(response.status).toBe(204);
      expect(revokeSessionAssociatedGrants).toHaveBeenCalledWith({
        provider,
        authorizations: { client: { grantId: 'grant-id' } },
        target: SessionGrantRevokeTarget.All,
      });
      expect(revokeSessionAssociatedGrants.mock.invocationCallOrder[0]!).toBeLessThan(
        destroy.mock.invocationCallOrder[0]!
      );
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('honors an explicit first-party grant revocation target', async () => {
      const destroy = jest.fn(async () => {});
      Sinon.stub(provider.Session, 'findByUid').resolves({
        accountId: mockUser.id,
        authorizations: { client: { grantId: 'grant-id' } },
        destroy,
      } as never);

      const response = await buildAccountRequest()
        .delete('/my-account/sessions/session-1')
        .query({ revokeGrantsTarget: SessionGrantRevokeTarget.FirstParty });

      expect(response.status).toBe(204);
      expect(revokeSessionAssociatedGrants).toHaveBeenCalledWith({
        provider,
        authorizations: { client: { grantId: 'grant-id' } },
        target: SessionGrantRevokeTarget.FirstParty,
      });
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('rejects revoking a session for an MFA-enrolled user when only 1FA is verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      const findByUidStub = Sinon.stub(provider.Session, 'findByUid');

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/sessions/session-1');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(findByUidStub.called).toBe(false);
    });

    it('allows revoking a session for an MFA-enrolled user when second factor is verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      const destroy = jest.fn(async () => {});
      Sinon.stub(provider.Session, 'findByUid').resolves({
        accountId: mockUser.id,
        authorizations: {},
        destroy,
      } as never);

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      }).delete('/my-account/sessions/session-1');

      expect(response.status).toBe(204);
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('rejects revoking a session without identity verification', async () => {
      const response = await buildAccountRequest({
        identityVerified: false,
        secondFactorVerified: false,
      }).delete('/my-account/sessions/session-1');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    });
  });
});
