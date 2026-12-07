import { UserScope } from '@logto/core-kit';
import { AccountCenterControlValue, type User } from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';

import {
  mockSignInExperience,
  mockUser,
  mockUserTotpMfaVerification,
} from '#src/__mocks__/index.js';
import { markSecondFactorVerified } from '#src/middleware/koa-auth/authentication-context.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const mockBuildVerificationRecordByIdAndType = jest.fn(async () => ({
  isVerified: true,
  identifier: { value: 'new@logto.io' },
}));

await mockEsmWithActual('../../libraries/verification.js', () => ({
  buildVerificationRecordByIdAndType: mockBuildVerificationRecordByIdAndType,
}));

const findUserById = jest.fn(async () => mockUser);
const updateUserById = jest.fn(async (_userId: string, data: Partial<User>) => ({
  ...mockUser,
  ...data,
}));
const findUserSsoIdentitiesByUserId = jest.fn(async () => []);

const mockedQueries = {
  users: {
    findUserById,
    updateUserById,
  },
  signInExperiences: {
    findDefaultSignInExperience: jest.fn(async () => mockSignInExperience),
  },
  userSsoIdentities: {
    findUserSsoIdentitiesByUserId,
  },
} satisfies Partial2<Queries>;

const checkIdentifierCollision = jest.fn(async () => {});
const mockedLibraries = {
  users: {
    checkIdentifierCollision,
  },
};

const emailAndPhoneRoutes = await pickDefault(import('./email-and-phone.js'));

describe('account email and phone routes', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries, undefined, mockedLibraries);

  const buildAccountRequest = ({
    identityVerified = true,
    secondFactorVerified = false,
    scopes = new Set<string>([UserScope.Email, UserScope.Phone]),
  }: {
    identityVerified?: boolean;
    secondFactorVerified?: boolean;
    scopes?: Set<string>;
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
              scopes,
            };
            if (secondFactorVerified) {
              markSecondFactorVerified(ctx.auth);
            }
            ctx.accountCenter = {
              enabled: true,
              fields: {
                email: AccountCenterControlValue.Edit,
                phone: AccountCenterControlValue.Edit,
              },
            };
            ctx.appendDataHookContext = jest.fn();

            return next();
          });
        },
        emailAndPhoneRoutes as never,
      ],
      tenantContext,
    });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /my-account/primary-email', () => {
    it('allows updating primary email with 1FA for a non-MFA user', async () => {
      mockBuildVerificationRecordByIdAndType.mockResolvedValueOnce({
        isVerified: true,
        identifier: { value: 'new@logto.io' },
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      })
        .post('/my-account/primary-email')
        .send({
          email: 'new@logto.io',
          newIdentifierVerificationRecordId: 'new-email-record-id',
        });

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryEmail: 'new@logto.io' });
    });

    it('rejects updating primary email for an MFA-enrolled user with only 1FA', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      })
        .post('/my-account/primary-email')
        .send({
          email: 'new@logto.io',
          newIdentifierVerificationRecordId: 'new-email-record-id',
        });

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('allows updating primary email for an MFA-enrolled user with second factor verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      mockBuildVerificationRecordByIdAndType.mockResolvedValueOnce({
        isVerified: true,
        identifier: { value: 'new@logto.io' },
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      })
        .post('/my-account/primary-email')
        .send({
          email: 'new@logto.io',
          newIdentifierVerificationRecordId: 'new-email-record-id',
        });

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryEmail: 'new@logto.io' });
    });
  });

  describe('DELETE /my-account/primary-email', () => {
    it('allows deleting primary email with 1FA for a non-MFA user', async () => {
      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/primary-email');

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryEmail: null });
    });

    it('rejects deleting primary email for an MFA-enrolled user with only 1FA', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/primary-email');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('allows deleting primary email for an MFA-enrolled user with second factor verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      }).delete('/my-account/primary-email');

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryEmail: null });
    });
  });

  describe('POST /my-account/primary-phone', () => {
    it('allows updating primary phone with 1FA for a non-MFA user', async () => {
      mockBuildVerificationRecordByIdAndType.mockResolvedValueOnce({
        isVerified: true,
        identifier: { value: '12345678901' },
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      })
        .post('/my-account/primary-phone')
        .send({
          phone: '12345678901',
          newIdentifierVerificationRecordId: 'new-phone-record-id',
        });

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryPhone: '12345678901' });
    });

    it('rejects updating primary phone for an MFA-enrolled user with only 1FA', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      })
        .post('/my-account/primary-phone')
        .send({
          phone: '12345678901',
          newIdentifierVerificationRecordId: 'new-phone-record-id',
        });

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('allows updating primary phone for an MFA-enrolled user with second factor verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      mockBuildVerificationRecordByIdAndType.mockResolvedValueOnce({
        isVerified: true,
        identifier: { value: '12345678901' },
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      })
        .post('/my-account/primary-phone')
        .send({
          phone: '12345678901',
          newIdentifierVerificationRecordId: 'new-phone-record-id',
        });

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryPhone: '12345678901' });
    });
  });

  describe('DELETE /my-account/primary-phone', () => {
    it('allows deleting primary phone with 1FA for a non-MFA user', async () => {
      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/primary-phone');

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryPhone: null });
    });

    it('rejects deleting primary phone for an MFA-enrolled user with only 1FA', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: false,
      }).delete('/my-account/primary-phone');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('allows deleting primary phone for an MFA-enrolled user with second factor verified', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({
        identityVerified: true,
        secondFactorVerified: true,
      }).delete('/my-account/primary-phone');

      expect(response.status).toBe(204);
      expect(updateUserById).toHaveBeenCalledWith(mockUser.id, { primaryPhone: null });
    });
  });
});
