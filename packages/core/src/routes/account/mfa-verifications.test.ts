/* eslint-disable max-lines -- Account MFA route scenarios are kept together. */
import { UserScope } from '@logto/core-kit';
import {
  AccountCenterControlValue,
  MfaFactor,
  MfaVerificationCodeEnrollment,
  type User,
} from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';
import type { Nullable } from '@silverhand/essentials';

import {
  mockSignInExperience,
  mockUser,
  mockUserTotpMfaVerification,
  mockUserWebAuthnMfaVerification,
} from '#src/__mocks__/index.js';
import { markSecondFactorVerified } from '#src/middleware/koa-auth/authentication-context.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const mockValidateTotpSecret = jest.fn();
const mockValidateTotpToken = jest.fn();
const { id, createdAt, ...mockWebAuthnBindMfa } = mockUserWebAuthnMfaVerification;

const mockBuildVerificationRecordByIdAndType = jest.fn(async () => ({
  isVerified: true,
  userId: mockUser.id,
  toBindMfa: () => mockWebAuthnBindMfa,
}));

await mockEsmWithActual('#src/libraries/verification-helpers/totp-validation.js', () => ({
  validateTotpSecret: mockValidateTotpSecret,
  validateTotpToken: mockValidateTotpToken,
}));

await mockEsmWithActual('#src/libraries/verification.js', () => ({
  buildVerificationRecordByIdAndType: mockBuildVerificationRecordByIdAndType,
}));

const mockRevokeUserSessionsAndGrants = jest.fn(async () => {
  // Session revocation is asserted through the mock calls only.
});

await mockEsmWithActual('#src/libraries/session/revoke-user.js', () => ({
  revokeUserSessionsAndGrants: mockRevokeUserSessionsAndGrants,
}));

const mockedQueries = {
  users: {
    findUserById: jest.fn(async () => mockUser),
    findUserByWebAuthnCredential: jest.fn(async (): Promise<Nullable<User>> => null),
    updateUserById: jest.fn(async (_userId: string, data: Partial<User>) => ({
      ...mockUser,
      ...data,
    })),
    updateUserWebAuthnMfaVerificationName: jest.fn(
      async (_userId: string, _verificationId: string, _name: string): Promise<Nullable<User>> =>
        mockUser
    ),
    deleteUserMfaVerificationById: jest.fn(
      async (_userId: string, _verificationId: string): Promise<Nullable<User>> => mockUser
    ),
  },
  signInExperiences: {
    findDefaultSignInExperience: jest.fn(async () => ({
      ...mockSignInExperience,
      mfa: {
        ...mockSignInExperience.mfa,
        factors: [MfaFactor.TOTP],
      },
    })),
  },
} satisfies Partial2<Queries>;

const {
  findUserById,
  findUserByWebAuthnCredential,
  updateUserById,
  updateUserWebAuthnMfaVerificationName,
  deleteUserMfaVerificationById,
} = mockedQueries.users;
const { findDefaultSignInExperience } = mockedQueries.signInExperiences;

const accountMfaRoutes = await pickDefault(import('./mfa-verifications.js'));

const getLastUpdatePayload = () => updateUserById.mock.calls.at(-1)?.[1];

const expectUpdatedMfaEnabled = (enabled: boolean) => {
  const updatePayload = getLastUpdatePayload();
  expect(updatePayload?.logtoConfig).toMatchObject({ mfa: { enabled } });
};

describe('account mfa verification routes', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries);

  /**
   * A requester whose authenticated user proved a second factor (the OIDC `mfa` step-up) unless a
   * case opts out, so tests about factor management focus on their own subject.
   */
  const buildAccountRequest = ({
    secondFactorVerified = true,
    fields = { mfa: AccountCenterControlValue.Edit },
  }: {
    secondFactorVerified?: boolean;
    fields?: Record<string, AccountCenterControlValue>;
  } = {}) =>
    createRequester({
      middlewares: [koaI18next(), koaErrorHandler()],
      authedRoutes: [
        (router) => {
          router.use(async (ctx, next) => {
            ctx.auth = {
              ...ctx.auth,
              id: mockUser.id,
              identityVerified: true,
              isFirstPartyClient: true,
              scopes: new Set([UserScope.Identities]),
              sessionUid: 'current-session',
            };
            if (secondFactorVerified) {
              markSecondFactorVerified(ctx.auth);
            }
            ctx.accountCenter = {
              enabled: true,
              fields,
            };
            ctx.appendDataHookContext = jest.fn();

            return next();
          });
        },
        accountMfaRoutes as never,
      ],
      tenantContext,
    });

  const accountRequest = buildAccountRequest();

  beforeEach(() => {
    mockValidateTotpSecret.mockReturnValue(true);
    mockValidateTotpToken.mockReturnValue(true);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('PUT /api/my-account/mfa-verifications/totp', () => {
    it('should replace the existing totp verification', async () => {
      const existingTotpVerification = {
        ...mockUserTotpMfaVerification,
        createdAt: '2024-01-01T00:00:00.000Z',
        lastUsedAt: '2024-01-02T00:00:00.000Z',
      };

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [existingTotpVerification],
      });

      const response = await accountRequest.put('/my-account/mfa-verifications/totp').send({
        secret: 'new_totp_secret',
        code: '123456',
      });

      expect(response.status).toBe(204);
      expect(mockValidateTotpSecret).toHaveBeenCalledWith('new_totp_secret');
      expect(mockValidateTotpToken).toHaveBeenCalledWith('new_totp_secret', '123456');

      const updatedMfaVerifications = updateUserById.mock.calls[0]?.[1].mfaVerifications;
      const [replacedTotpVerification] = updatedMfaVerifications ?? [];

      expect(updateUserById).toHaveBeenCalledWith(
        mockUser.id,
        expect.objectContaining({
          mfaVerifications: [expect.any(Object)],
        })
      );
      expectUpdatedMfaEnabled(true);
      expect(replacedTotpVerification).toEqual(
        expect.objectContaining({
          type: MfaFactor.TOTP,
          key: 'new_totp_secret',
        })
      );
      expect(replacedTotpVerification?.id).not.toBe(existingTotpVerification.id);
      expect(replacedTotpVerification?.createdAt).not.toBe(existingTotpVerification.createdAt);
      expect(replacedTotpVerification).not.toHaveProperty('lastUsedAt');
    });

    it('should create a new totp verification if the user has none', async () => {
      findUserById.mockResolvedValueOnce(mockUser);

      const response = await accountRequest.put('/my-account/mfa-verifications/totp').send({
        secret: 'new_totp_secret',
        code: '123456',
      });

      expect(response.status).toBe(204);
      expect(mockValidateTotpSecret).toHaveBeenCalledWith('new_totp_secret');
      expect(mockValidateTotpToken).toHaveBeenCalledWith('new_totp_secret', '123456');
      expect(updateUserById).toHaveBeenCalledWith(
        mockUser.id,
        expect.objectContaining({
          mfaVerifications: [
            expect.objectContaining({
              type: 'Totp',
              key: 'new_totp_secret',
            }),
          ],
        })
      );
      expectUpdatedMfaEnabled(true);
    });

    it('should return 400 for an invalid totp secret', async () => {
      mockValidateTotpSecret.mockReturnValueOnce(false);

      const response = await accountRequest.put('/my-account/mfa-verifications/totp').send({
        secret: 'invalid_secret',
        code: '123456',
      });

      expect(response.status).toBe(400);
      expect(mockValidateTotpSecret).toHaveBeenCalledWith('invalid_secret');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('should return 400 for an invalid totp code', async () => {
      mockValidateTotpToken.mockReturnValueOnce(false);

      const response = await accountRequest.put('/my-account/mfa-verifications/totp').send({
        secret: 'new_totp_secret',
        code: 'bad-code',
      });

      expect(response.status).toBe(400);
      expect(mockValidateTotpToken).toHaveBeenCalledWith('new_totp_secret', 'bad-code');
      expect(updateUserById).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/my-account/mfa-verifications backup codes', () => {
    it('replaces an exhausted backup code record when generating new codes', async () => {
      const exhaustedBackupCode = {
        id: 'exhausted-backup-code',
        createdAt: '2024-01-01T00:00:00.000Z',
        type: MfaFactor.BackupCode as const,
        codes: [{ code: '0123456789', usedAt: '2024-01-02T00:00:00.000Z' }],
      };

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification, exhaustedBackupCode],
      });
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.BackupCode] },
      });

      const codes = Array.from({ length: 10 }, (_, index) => index.toString(16).padStart(10, '0'));
      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.BackupCode,
        codes,
      });

      expect(response.status).toBe(204);

      const updatedMfaVerifications = getLastUpdatePayload()?.mfaVerifications ?? [];
      expect(updatedMfaVerifications).toHaveLength(2);
      expect(updatedMfaVerifications.some(({ id }) => id === exhaustedBackupCode.id)).toBe(false);
      expect(updatedMfaVerifications).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: MfaFactor.TOTP }),
          expect.objectContaining({
            type: MfaFactor.BackupCode,
            codes: codes.map((code) => expect.objectContaining({ code })),
          }),
        ])
      );
      expectUpdatedMfaEnabled(true);
    });

    it('rejects adding backup codes when user only has an email verification code MFA record', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [
          {
            id: 'email-mfa',
            createdAt: '2024-01-01T00:00:00.000Z',
            type: MfaFactor.EmailVerificationCode,
          },
        ],
      });
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.BackupCode] },
      });

      const codes = Array.from({ length: 10 }, (_, index) => index.toString(16).padStart(10, '0'));
      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.BackupCode,
        codes,
      });

      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ code: 'session.mfa.backup_code_can_not_be_alone' });
      expect(updateUserById).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/my-account/mfa-verifications email and phone verification codes', () => {
    const mockCodeFactorsEnabled = () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: {
          ...mockSignInExperience.mfa,
          factors: [MfaFactor.EmailVerificationCode, MfaFactor.PhoneVerificationCode],
        },
      });
    };

    it.each([MfaFactor.EmailVerificationCode, MfaFactor.PhoneVerificationCode])(
      'enrolls %s for the primary identifier',
      async (type) => {
        findUserById.mockResolvedValueOnce({
          ...mockUser,
          mfaVerifications: [mockUserTotpMfaVerification],
        });
        mockCodeFactorsEnabled();

        const response = await accountRequest.post('/my-account/mfa-verifications').send({ type });

        expect(response.status).toBe(204);
        expect(getLastUpdatePayload()?.mfaVerifications).toMatchObject([
          mockUserTotpMfaVerification,
          { type },
        ]);
        expectUpdatedMfaEnabled(true);
      }
    );

    it('rejects enrolling a factor the user already has', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [
          {
            id: 'email-mfa',
            createdAt: new Date().toISOString(),
            type: MfaFactor.EmailVerificationCode,
          },
        ],
      });
      mockCodeFactorsEnabled();

      const response = await accountRequest
        .post('/my-account/mfa-verifications')
        .send({ type: MfaFactor.EmailVerificationCode });

      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ code: 'user.email_mfa_already_in_use' });
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it.each([
      [
        MfaFactor.EmailVerificationCode,
        { primaryEmail: null },
        'user.email_mfa_requires_primary_email',
      ],
      [
        MfaFactor.PhoneVerificationCode,
        { primaryPhone: null },
        'user.phone_mfa_requires_primary_phone',
      ],
    ] as const)(
      'rejects enrolling %s without the primary identifier',
      async (type, profile, code) => {
        // The other identifier stays, so a check of the wrong one would pass.
        findUserById.mockResolvedValueOnce({ ...mockUser, ...profile });
        mockCodeFactorsEnabled();

        const response = await accountRequest.post('/my-account/mfa-verifications').send({ type });

        expect(response.status).toBe(422);
        expect(response.body).toMatchObject({ code });
        expect(updateUserById).not.toHaveBeenCalled();
      }
    );

    it('rejects enrolling a factor the sign-in experience does not enable', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.PhoneVerificationCode] },
      });

      const response = await accountRequest
        .post('/my-account/mfa-verifications')
        .send({ type: MfaFactor.EmailVerificationCode });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'session.mfa.mfa_factor_not_enabled' });
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('enrolls in explicit enrollment mode', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: {
          ...mockSignInExperience.mfa,
          factors: [MfaFactor.EmailVerificationCode],
          verificationCodeEnrollment: MfaVerificationCodeEnrollment.Explicit,
        },
      });

      const response = await accountRequest
        .post('/my-account/mfa-verifications')
        .send({ type: MfaFactor.EmailVerificationCode });

      expect(response.status).toBe(204);
      expect(getLastUpdatePayload()?.mfaVerifications).toMatchObject([
        { type: MfaFactor.EmailVerificationCode },
      ]);
      expectUpdatedMfaEnabled(true);
    });
  });

  describe('GET /api/my-account/mfa-verifications', () => {
    it('should not expose the stored WebAuthn credential', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [
          {
            ...mockUserWebAuthnMfaVerification,
            rpId: 'auth.example.com',
            transports: ['internal'],
            counter: 7,
          },
        ],
      });

      const response = await accountRequest.get('/my-account/mfa-verifications');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([
        {
          id: mockUserWebAuthnMfaVerification.id,
          type: MfaFactor.WebAuthn,
          createdAt: mockUserWebAuthnMfaVerification.createdAt,
          agent: 'agent',
        },
      ]);
    });
  });

  describe('GET /api/my-account/mfa-verifications/backup-codes', () => {
    it('returns the usable backup code record when an exhausted record also exists', async () => {
      const exhaustedBackupCode = {
        id: 'exhausted-backup-code',
        createdAt: '2024-01-01T00:00:00.000Z',
        type: MfaFactor.BackupCode as const,
        codes: [{ code: '0123456789', usedAt: '2024-01-02T00:00:00.000Z' }],
      };
      const usableBackupCode = {
        id: 'usable-backup-code',
        createdAt: '2024-02-01T00:00:00.000Z',
        type: MfaFactor.BackupCode as const,
        codes: [{ code: '0123456789' }, { code: '9876543210', usedAt: '2024-02-02T00:00:00.000Z' }],
      };

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [exhaustedBackupCode, usableBackupCode],
      });

      const response = await accountRequest.get('/my-account/mfa-verifications/backup-codes');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ codes: usableBackupCode.codes });
    });
  });

  describe('POST /api/my-account/mfa-verifications passkey permission and binding', () => {
    it('should allow WebAuthn binding when passkeySignIn.enabled is true (without MFA factor)', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [] },
        passkeySignIn: { enabled: true, showPasskeyButton: true, allowAutofill: false },
      });

      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.WebAuthn,
        newIdentifierVerificationRecordId: 'fake_record_id',
      });

      expect(response.status).toBe(204);
      expect(findDefaultSignInExperience).toHaveBeenCalled();
      expect(getLastUpdatePayload()).not.toHaveProperty('logtoConfig');
    });

    it('should reject WebAuthn binding when both mfa.factors and passkeySignIn.enabled are off', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [] },
        passkeySignIn: { enabled: false, showPasskeyButton: false, allowAutofill: false },
      });

      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.WebAuthn,
        newIdentifierVerificationRecordId: 'fake_record_id',
      });

      expect(response.status).toBe(400);
      expect(findDefaultSignInExperience).toHaveBeenCalled();
    });

    it('should use fields.passkey for WebAuthn permission', async () => {
      const passkeyRequest = buildAccountRequest({
        fields: {
          mfa: AccountCenterControlValue.Off,
          passkey: AccountCenterControlValue.Edit,
        },
      });

      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.WebAuthn] },
      });

      const response = await passkeyRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.WebAuthn,
        newIdentifierVerificationRecordId: 'fake_record_id',
      });

      expect(response.status).toBe(204);
      expectUpdatedMfaEnabled(true);
      // Permission check passed, and WebAuthn is treated as MFA when enabled in MFA factors.
      expect(findDefaultSignInExperience).toHaveBeenCalled();
    });

    it('should fall back to fields.mfa for non-WebAuthn types', async () => {
      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.TOTP,
        secret: 'totp_secret',
      });

      // Uses fields.mfa which is Edit, so permission passes; TOTP is in factors
      expect(response.status).toBe(204);
      expectUpdatedMfaEnabled(true);
    });
  });

  describe('PATCH /api/my-account/mfa-verifications/:id/name passkey permission', () => {
    it('should use fields.passkey for permission', async () => {
      const passkeyRequest = buildAccountRequest({
        fields: {
          mfa: AccountCenterControlValue.Off,
          passkey: AccountCenterControlValue.Edit,
        },
      });

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });

      const response = await passkeyRequest
        .patch(`/my-account/mfa-verifications/${mockUserWebAuthnMfaVerification.id}/name`)
        .send({ name: 'new-name' });

      expect(response.status).toBe(200);
      // The rename is applied against the current row, never by writing back the array read
      // earlier, which could roll back a concurrent counter advance or backup-code consumption.
      expect(updateUserWebAuthnMfaVerificationName).toHaveBeenCalledWith(
        mockUser.id,
        mockUserWebAuthnMfaVerification.id,
        'new-name'
      );
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('should return not found when the entry disappeared before the atomic rename', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });
      updateUserWebAuthnMfaVerificationName.mockResolvedValueOnce(null);

      const response = await accountRequest
        .patch(`/my-account/mfa-verifications/${mockUserWebAuthnMfaVerification.id}/name`)
        .send({ name: 'new-name' });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'verification_record.not_found' });
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('should reject when passkey field is not editable', async () => {
      const passkeyRequest = buildAccountRequest({
        fields: {
          mfa: AccountCenterControlValue.Edit,
          passkey: AccountCenterControlValue.ReadOnly,
        },
      });

      const response = await passkeyRequest
        .patch(`/my-account/mfa-verifications/${mockUserWebAuthnMfaVerification.id}/name`)
        .send({ name: 'new-name' });

      expect(response.status).toBe(400);
    });
  });

  describe('DELETE /api/my-account/mfa-verifications/:id passkey permission', () => {
    it('should use fields.passkey for WebAuthn verification deletion', async () => {
      const passkeyRequest = buildAccountRequest({
        fields: {
          mfa: AccountCenterControlValue.Off,
          passkey: AccountCenterControlValue.Edit,
        },
      });

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });

      const response = await passkeyRequest.delete(
        `/my-account/mfa-verifications/${mockUserWebAuthnMfaVerification.id}`
      );

      expect(response.status).toBe(204);
    });

    it('should use fields.mfa for non-WebAuthn verification deletion', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await accountRequest.delete(
        `/my-account/mfa-verifications/${mockUserTotpMfaVerification.id}`
      );

      // Fields.mfa = Edit, so should pass
      expect(response.status).toBe(204);
      expect(deleteUserMfaVerificationById).toHaveBeenCalledWith(
        mockUser.id,
        mockUserTotpMfaVerification.id
      );
      // The stale array read above is never written back.
      expect(updateUserById).not.toHaveBeenCalled();
      // Removing a factor revokes every other session and grant, keeping the current browser.
      expect(mockRevokeUserSessionsAndGrants).toHaveBeenCalledWith(expect.anything(), mockUser.id, {
        keepSessionUid: 'current-session',
      });
    });

    it('should return not found when the entry disappeared before the atomic delete', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      deleteUserMfaVerificationById.mockResolvedValueOnce(null);

      const response = await accountRequest.delete(
        `/my-account/mfa-verifications/${mockUserTotpMfaVerification.id}`
      );

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'verification_record.not_found' });
      expect(mockRevokeUserSessionsAndGrants).not.toHaveBeenCalled();
    });

    it('should reject WebAuthn deletion when passkey field is not editable', async () => {
      const passkeyRequest = buildAccountRequest({
        fields: {
          mfa: AccountCenterControlValue.Edit,
          passkey: AccountCenterControlValue.ReadOnly,
        },
      });

      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });

      const response = await passkeyRequest.delete(
        `/my-account/mfa-verifications/${mockUserWebAuthnMfaVerification.id}`
      );

      expect(response.status).toBe(400);
    });
  });

  describe('second-factor step-up for MFA-enrolled users', () => {
    const backupCodes = Array.from({ length: 10 }, (_, index) =>
      index.toString(16).padStart(10, '0')
    );
    const backupCodeVerification = {
      id: 'backup-code',
      createdAt: '2024-01-01T00:00:00.000Z',
      type: MfaFactor.BackupCode as const,
      codes: [{ code: '0123456789' }],
    };

    it('rejects adding a factor when the user has MFA and no second factor is proved', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });
      // The step-up check runs before the sign-in-experience lookup, so no factor configuration
      // is consumed here; leaving a `mockResolvedValueOnce` queued would leak into the next test.

      const response = await buildAccountRequest({ secondFactorVerified: false })
        .post('/my-account/mfa-verifications')
        .send({ type: MfaFactor.BackupCode, codes: backupCodes });

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
      // The challenge must ask for the `mfa` class, not the first factor the caller already has.
      expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('rejects deleting a factor when the user has MFA and no second factor is proved', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({ secondFactorVerified: false }).delete(
        `/my-account/mfa-verifications/${mockUserTotpMfaVerification.id}`
      );

      expect(response.status).toBe(401);
      expect(updateUserById).not.toHaveBeenCalled();
      expect(deleteUserMfaVerificationById).not.toHaveBeenCalled();
      expect(mockRevokeUserSessionsAndGrants).not.toHaveBeenCalled();
    });

    it('rejects replacing a TOTP factor when the user has MFA and no second factor is proved', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserTotpMfaVerification],
      });

      const response = await buildAccountRequest({ secondFactorVerified: false })
        .put('/my-account/mfa-verifications/totp')
        .send({ secret: 'new_totp_secret', code: '123456' });

      expect(response.status).toBe(401);
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('rejects reading backup codes when the user has MFA and no second factor is proved', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [backupCodeVerification],
      });

      const response = await buildAccountRequest({ secondFactorVerified: false }).get(
        '/my-account/mfa-verifications/backup-codes'
      );

      expect(response.status).toBe(401);
    });

    it('rejects reading backup codes when the account center does not enable the mfa field', async () => {
      // The account-center gate runs before the user is read, so no user mock is queued here.
      const response = await buildAccountRequest({
        fields: { mfa: AccountCenterControlValue.Off },
      }).get('/my-account/mfa-verifications/backup-codes');

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'account_center.field_not_enabled' });
    });

    it.each([
      ['totp-secret', 'totp-secret/generate'],
      ['backup-codes', 'backup-codes/generate'],
    ])(
      'rejects generating %s when the user has MFA and no second factor is proved',
      async (_, pathname) => {
        findUserById.mockResolvedValueOnce({
          ...mockUser,
          mfaVerifications: [mockUserTotpMfaVerification],
        });

        const response = await buildAccountRequest({ secondFactorVerified: false }).post(
          `/my-account/mfa-verifications/${pathname}`
        );

        expect(response.status).toBe(401);
        expect(response.headers['www-authenticate']).toContain('acr_values="urn:logto:acr:mfa"');
      }
    );

    it.each([
      ['totp-secret', 'totp-secret/generate'],
      ['backup-codes', 'backup-codes/generate'],
    ])(
      'allows generating %s for an MFA-enrolled user when second factor is verified',
      async (_, pathname) => {
        findUserById.mockResolvedValueOnce({
          ...mockUser,
          mfaVerifications: [mockUserTotpMfaVerification],
        });

        const response = await buildAccountRequest({ secondFactorVerified: true }).post(
          `/my-account/mfa-verifications/${pathname}`
        );

        expect(response.status).toBe(200);
      }
    );

    it('rejects a WebAuthn registration record owned by another user', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.WebAuthn] },
      });
      mockBuildVerificationRecordByIdAndType.mockResolvedValueOnce({
        isVerified: true,
        userId: 'another-user',
        toBindMfa: () => mockWebAuthnBindMfa,
      });

      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.WebAuthn,
        newIdentifierVerificationRecordId: 'another_users_record',
      });

      expect(response.status).toBe(401);
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('rejects a WebAuthn credential another account already registered', async () => {
      findDefaultSignInExperience.mockResolvedValueOnce({
        ...mockSignInExperience,
        mfa: { ...mockSignInExperience.mfa, factors: [MfaFactor.WebAuthn] },
      });
      findUserByWebAuthnCredential.mockResolvedValueOnce({
        ...mockUser,
        id: 'another-user',
      });

      const response = await accountRequest.post('/my-account/mfa-verifications').send({
        type: MfaFactor.WebAuthn,
        newIdentifierVerificationRecordId: 'replayed_record',
      });

      expect(response.status).toBe(400);
      expect(updateUserById).not.toHaveBeenCalled();
    });

    it('keeps factor enrolment available to a user without MFA and without a second factor', async () => {
      const response = await buildAccountRequest({ secondFactorVerified: false })
        .post('/my-account/mfa-verifications')
        .send({ type: MfaFactor.TOTP, secret: 'totp_secret' });

      expect(response.status).toBe(204);
    });
  });
});
/* eslint-enable max-lines */
