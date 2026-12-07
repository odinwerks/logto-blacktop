import { UserScope } from '@logto/core-kit';
import { AccountCenterControlValue } from '@logto/schemas';
import { pickDefault } from '@logto/shared/esm';
import { Provider } from 'oidc-provider';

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

const findUserActiveApplicationGrants = jest.fn(async () => []);
const revokeUserGrantById = jest.fn(async () => {});
const removeUserSessionAuthorizationByGrantId = jest.fn(async () => {});
const mockedLibraries = {
  session: {
    findUserActiveApplicationGrants,
    revokeUserGrantById,
    removeUserSessionAuthorizationByGrantId,
  },
};

const accountGrantRoutes = await pickDefault(import('./grants.js'));

describe('account grant routes', () => {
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
        accountGrantRoutes as never,
      ],
      tenantContext,
    });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /my-account/grants', () => {
    it('allows listing grants with first-factor verification only', async () => {
      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).get('/my-account/grants');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ grants: [] });
      expect(findUserById).not.toHaveBeenCalled();
    });

    it('rejects listing grants without identity verification', async () => {
      const response = await buildAccountRequest({
        identityVerified: false,
        secondFactorVerified: false,
      }).get('/my-account/grants');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    });
  });

  describe('DELETE /my-account/grants/:grantId', () => {
    it('allows revoking a grant with 1FA when the user has no MFA enrolled', async () => {
      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/grants/grant-1');

      expect(response.status).toBe(204);
      expect(revokeUserGrantById).toHaveBeenCalledWith(provider, mockUser.id, 'grant-1');
      expect(removeUserSessionAuthorizationByGrantId).toHaveBeenCalledWith(
        provider,
        mockUser.id,
        'grant-1'
      );
    });

    it('rejects revoking a grant for an MFA-enrolled user when only 1FA is verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/grants/grant-1');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(revokeUserGrantById).not.toHaveBeenCalled();
      expect(removeUserSessionAuthorizationByGrantId).not.toHaveBeenCalled();
    });

    it('allows revoking a grant for an MFA-enrolled user when second factor is verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      }).delete('/my-account/grants/grant-1');

      expect(response.status).toBe(204);
      expect(revokeUserGrantById).toHaveBeenCalledWith(provider, mockUser.id, 'grant-1');
    });

    it('rejects revoking a grant without identity verification', async () => {
      const response = await buildAccountRequest({
        identityVerified: false,
        secondFactorVerified: false,
      }).delete('/my-account/grants/grant-1');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(revokeUserGrantById).not.toHaveBeenCalled();
    });
  });
});
