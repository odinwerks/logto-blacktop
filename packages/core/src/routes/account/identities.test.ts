import { UserScope } from '@logto/core-kit';
import { AccountCenterControlValue } from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';

import { mockUser, mockUserTotpMfaVerification } from '#src/__mocks__/index.js';
import { markSecondFactorVerified } from '#src/middleware/koa-auth/authentication-context.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Libraries from '#src/tenants/Libraries.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const mockBuildVerificationRecordByIdAndType = jest.fn(async () => ({
  isVerified: true,
  toUserProfile: async () => ({
    socialIdentity: { target: 'github', userInfo: { id: 'new-social-user' } },
  }),
  getTokenSetSecret: async () => undefined,
}));

await mockEsmWithActual('../../libraries/verification.js', () => ({
  buildVerificationRecordByIdAndType: mockBuildVerificationRecordByIdAndType,
}));

const findUserById = jest.fn(async () => mockUser);
const updateUserById = jest.fn(async (_userId: string, data: Partial<typeof mockUser>) => ({
  ...mockUser,
  ...data,
}));
const deleteUserIdentity = jest.fn(async () => mockUser);

const mockedQueries = {
  users: {
    findUserById,
    updateUserById,
    deleteUserIdentity,
  },
  userSsoIdentities: {
    findUserSsoIdentitiesByUserId: jest.fn(async () => []),
  },
} satisfies Partial2<Queries>;

const mockedLibraries = {
  users: {
    checkIdentifierCollision: jest.fn(async () => {}),
  },
  socials: {
    upsertSocialTokenSetSecret: jest.fn(),
  },
} satisfies Partial2<Libraries>;

const identitiesRoutes = await pickDefault(import('./identities.js'));

describe('account social identity MFA gates', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries, undefined, mockedLibraries);

  const buildRequester = ({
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
              scopes: new Set([UserScope.Identities]),
            };
            if (secondFactorVerified) {
              markSecondFactorVerified(ctx.auth);
            }
            ctx.accountCenter = {
              enabled: true,
              fields: { social: AccountCenterControlValue.Edit },
            };
            ctx.appendDataHookContext = jest.fn();
            return next();
          });
        },
        identitiesRoutes as never,
      ],
      tenantContext,
    });

  const mutate = (
    request: ReturnType<typeof buildRequester>,
    method: 'post' | 'put' | 'delete'
  ) => {
    if (method === 'delete') {
      return request.delete('/my-account/identities/connector1');
    }

    return request[method]('/my-account/identities').send({
      newIdentifierVerificationRecordId: 'social-verification-record-id',
    });
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe.each(['post', 'put', 'delete'] as const)('%s /my-account/identities', (method) => {
    it('allows a non-MFA user with 1FA', async () => {
      const response = await mutate(buildRequester(), method);

      expect(response.status).toBe(204);
    });

    it('rejects an MFA-enrolled user with only 1FA before mutating', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await mutate(buildRequester(), method);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(mockBuildVerificationRecordByIdAndType).not.toHaveBeenCalled();
      expect(updateUserById).not.toHaveBeenCalled();
      expect(deleteUserIdentity).not.toHaveBeenCalled();
    });

    it('allows an MFA-enrolled user with 2FA', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await mutate(buildRequester({ secondFactorVerified: true }), method);

      expect(response.status).toBe(204);
    });

    it('still requires recent authentication for a non-MFA user', async () => {
      const response = await mutate(buildRequester({ identityVerified: false }), method);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(updateUserById).not.toHaveBeenCalled();
      expect(deleteUserIdentity).not.toHaveBeenCalled();
    });
  });
});
