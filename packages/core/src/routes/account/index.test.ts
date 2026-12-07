import { UserScope } from '@logto/core-kit';
import { AccountCenterControlValue, type AccountCenter, type User } from '@logto/schemas';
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
const mockValidatePassword = jest.fn();
const mockRevokeUserSessionsAndGrants = jest.fn(async () => {});

await mockEsmWithActual('./email-and-phone.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./grants.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./identities.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./logto-config.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./mfa-verifications.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./sessions.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('./third-party-tokens.js', () => ({ default: jest.fn() }));
await mockEsmWithActual('../experience/classes/libraries/password-validator.js', () => ({
  PasswordValidator: class {
    public async validatePassword(...args: unknown[]) {
      return mockValidatePassword(...args);
    }
  },
}));

await mockEsmWithActual('#src/libraries/session/revoke-user.js', () => ({
  revokeUserSessionsAndGrants: mockRevokeUserSessionsAndGrants,
}));

await mockEsmWithActual('#src/libraries/user.utils.js', () => ({
  encryptUserPassword: jest.fn().mockResolvedValue({
    passwordEncrypted: 'encrypted_password',
    passwordEncryptionMethod: mockUser.passwordEncryptionMethod,
  }),
}));

const mockedQueries = {
  users: {
    findUserById: jest.fn(async () => mockUser),
    updateUserById: jest.fn(async (_userId: string, data: Partial<User>) => ({
      ...mockUser,
      ...data,
    })),
  },
  signInExperiences: {
    findDefaultSignInExperience: jest.fn(async () => mockSignInExperience),
  },
  accountCenters: {
    findDefaultAccountCenter: jest.fn(
      async (): Promise<AccountCenter> => ({
        tenantId: mockUser.tenantId,
        id: 'default',
        enabled: true,
        fields: {
          password: AccountCenterControlValue.Edit,
        },
        webauthnRelatedOrigins: [],
        deleteAccountUrl: null,
        customCss: null,
        profileFields: [],
        maximumAuthenticationAgeInSeconds: 600,
      })
    ),
  },
} satisfies Partial2<Queries>;

const mockedLibraries = {
  users: {
    checkIdentifierCollision: jest.fn(),
  },
};

const accountRoutes = await pickDefault(import('./index.js'));

describe('account routes password', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries, undefined, mockedLibraries);
  const buildAccountRequest = ({
    identityVerified = true,
    secondFactorVerified = false,
    scopes = new Set<string>(),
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
              sessionUid: 'current-session',
            };
            if (secondFactorVerified) {
              markSecondFactorVerified(ctx.auth);
            }
            ctx.appendDataHookContext = jest.fn();

            return next();
          });
        },
        accountRoutes as never,
      ],
      tenantContext,
    });

  const accountRequest = buildAccountRequest();

  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('POST /my-account/password should update passwordUpdatedAt', async () => {
    const now = new Date('2026-01-10T00:00:00.000Z');
    const newPassword = 'V@lidPassword123!';
    jest.useFakeTimers().setSystemTime(now);

    const response = await accountRequest.post('/my-account/password').send({
      password: newPassword,
    });

    expect(response.status).toBe(204);
    expect(mockValidatePassword).toHaveBeenCalled();

    const [, payload] = mockedQueries.users.updateUserById.mock.calls[0] as [string, Partial<User>];
    expect(payload.passwordUpdatedAt).toBe(now.getTime());
    expect(payload.isPasswordExpired).toBe(false);
    // A password change revokes every other session and grant, keeping the current browser.
    expect(mockRevokeUserSessionsAndGrants).toHaveBeenCalledWith(expect.anything(), mockUser.id, {
      keepSessionUid: 'current-session',
    });
  });

  it('rejects setting a password on a social-only account without recent authentication', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      passwordEncrypted: null,
      primaryEmail: null,
      primaryPhone: null,
    });

    const response = await buildAccountRequest({ identityVerified: false })
      .post('/my-account/password')
      .send({ password: 'V@lidPassword123!' });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(mockRevokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('rejects changing password for an MFA-enrolled user when only first-factor verification is present', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });

    const response = await buildAccountRequest({
      identityVerified: true,
      secondFactorVerified: false,
    })
      .post('/my-account/password')
      .send({ password: 'V@lidPassword123!' });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(mockRevokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('allows changing password for an MFA-enrolled user when second factor is verified', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });

    const response = await buildAccountRequest({
      identityVerified: true,
      secondFactorVerified: true,
    })
      .post('/my-account/password')
      .send({ password: 'V@lidPassword123!' });

    expect(response.status).toBe(204);
    expect(mockedQueries.users.updateUserById).toHaveBeenCalled();
    expect(mockRevokeUserSessionsAndGrants).toHaveBeenCalled();
  });

  it('rejects changing MFA settings when the user has MFA and no second factor is proved', async () => {
    mockedQueries.accountCenters.findDefaultAccountCenter.mockResolvedValueOnce({
      tenantId: mockUser.tenantId,
      id: 'default',
      enabled: true,
      fields: { mfa: AccountCenterControlValue.Edit },
      webauthnRelatedOrigins: [],
      deleteAccountUrl: null,
      customCss: null,
      profileFields: [],
      maximumAuthenticationAgeInSeconds: 600,
    });
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });

    const response = await buildAccountRequest({
      scopes: new Set([UserScope.Identities]),
    })
      .patch('/my-account/mfa-settings')
      .send({ skipMfaOnSignIn: true });

    expect(response.status).toBe(401);
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
  });

  it('updates MFA settings for an MFA-enrolled user who proved a second factor', async () => {
    mockedQueries.accountCenters.findDefaultAccountCenter.mockResolvedValueOnce({
      tenantId: mockUser.tenantId,
      id: 'default',
      enabled: true,
      fields: { mfa: AccountCenterControlValue.Edit },
      webauthnRelatedOrigins: [],
      deleteAccountUrl: null,
      customCss: null,
      profileFields: [],
      maximumAuthenticationAgeInSeconds: 600,
    });
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });

    const response = await buildAccountRequest({
      scopes: new Set([UserScope.Identities]),
      secondFactorVerified: true,
    })
      .patch('/my-account/mfa-settings')
      .send({ skipMfaOnSignIn: true });

    expect(response.status).toBe(200);
    expect(mockedQueries.users.updateUserById).toHaveBeenCalledWith(
      mockUser.id,
      expect.objectContaining({
        logtoConfig: expect.objectContaining({
          mfa: expect.objectContaining({ skipMfaOnSignIn: true }),
        }),
      })
    );
  });
});
