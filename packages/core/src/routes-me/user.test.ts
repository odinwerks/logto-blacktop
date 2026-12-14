/* eslint-disable max-lines */
import { type User, VerificationType } from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';

import {
  mockSignInExperience,
  mockUser,
  mockUserTotpMfaVerification,
} from '#src/__mocks__/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import { verificationRecordIdHeader } from '#src/middleware/koa-auth/constants.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsm, mockEsmWithActual } = createMockUtils(jest);

const revokeUserSessionsAndGrants = jest.fn();
mockEsm('#src/libraries/session/revoke-user.js', () => ({ revokeUserSessionsAndGrants }));

const assertFirstPartyClient = jest.fn();
await mockEsmWithActual('#src/utils/assert-first-party-client.js', () => ({
  assertFirstPartyClient,
}));

await mockEsmWithActual('#src/libraries/user.utils.js', () => ({
  encryptUserPassword: jest.fn().mockResolvedValue({
    passwordEncrypted: 'encrypted_password',
    passwordEncryptionMethod: mockUser.passwordEncryptionMethod,
  }),
}));

const checkPasswordPolicyForUser = jest.fn().mockResolvedValue([]);
await mockEsmWithActual('../utils/password.js', () => ({
  checkPasswordPolicyForUser,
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
  verificationRecords: {
    findActiveVerificationRecordById: jest.fn(),
    consumeActiveVerificationRecordByIdAndUserId: jest.fn(),
  },
} satisfies Partial2<Queries>;

const mockedLibraries = {
  users: {
    checkIdentifierCollision: jest.fn(),
    verifyUserPassword: jest.fn(),
  },
  verificationStatuses: {
    createVerificationStatus: jest.fn(),
    checkVerificationStatus: jest.fn(),
    hasRecentVerificationStatus: jest.fn(),
  },
};

const meUserRoutes = await pickDefault(import('./user.js'));

describe('me user routes', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries, undefined, mockedLibraries);
  const meRequest = createRequester({
    middlewares: [koaI18next(), koaErrorHandler()],
    authedRoutes: [
      (router) => {
        router.use(async (ctx, next) => {
          ctx.auth = {
            ...ctx.auth,
            id: mockUser.id,
            clientId: 'first-party-client',
          };

          return next();
        });
      },
      meUserRoutes as never,
    ],
    tenantContext,
  });

  beforeEach(() => {
    mockedQueries.users.findUserById.mockReset().mockResolvedValue(mockUser);
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockReset();
    mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId.mockReset();
    mockedLibraries.verificationStatuses.checkVerificationStatus.mockReset();
    mockedLibraries.verificationStatuses.hasRecentVerificationStatus.mockReset();
    // eslint-disable-next-line unicorn/no-useless-undefined
    assertFirstPartyClient.mockReset().mockResolvedValue(undefined);
    checkPasswordPolicyForUser.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('rejects a primary-email pivot when only the new attacker email was verified', async () => {
    mockedLibraries.verificationStatuses.hasRecentVerificationStatus.mockResolvedValueOnce(false);

    const response = await meRequest.patch('/').send({ primaryEmail: 'attacker@example.com' });

    expect(response.status).toBe(422);
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).toHaveBeenCalledWith(
      mockUser.id,
      'attacker@example.com'
    );
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
  });

  it('allows a primary-email change with new-email proof and recent account authentication', async () => {
    mockedLibraries.verificationStatuses.hasRecentVerificationStatus.mockResolvedValueOnce(true);

    const response = await meRequest.patch('/').send({ primaryEmail: 'new@example.com' });

    expect(response.status).toBe(200);
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).toHaveBeenCalledWith(
      mockUser.id,
      'new@example.com'
    );
    expect(mockedLibraries.verificationStatuses.hasRecentVerificationStatus).toHaveBeenCalledWith(
      mockUser.id,
      [null, mockUser.primaryEmail]
    );
    expect(mockedQueries.users.updateUserById).toHaveBeenCalledWith(
      mockUser.id,
      expect.objectContaining({ primaryEmail: 'new@example.com' })
    );
  });

  it('POST /password should update passwordUpdatedAt', async () => {
    const now = new Date('2026-01-10T00:00:00.000Z');
    jest.useFakeTimers().setSystemTime(now);

    const response = await meRequest.post('/password').send({ password: 'Password123' });

    expect(response.status).toBe(204);

    const [, payload] = mockedQueries.users.updateUserById.mock.calls[0] as [string, Partial<User>];
    expect(payload.passwordUpdatedAt).toBe(now.getTime());
    expect(payload.isPasswordExpired).toBe(false);
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).toHaveBeenCalledWith(
      mockUser.id,
      null
    );
    expect(assertFirstPartyClient).toHaveBeenCalledWith(
      tenantContext.queries,
      'first-party-client',
      { requireClientId: true }
    );
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(expect.anything(), mockUser.id, {
      keepSessionUid: undefined,
    });
  });

  it('rejects a third-party non-MFA password change before accepting verification status', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await meRequest.post('/password').send({ password: 'Password123' });

    expect(response.status).toBe(403);
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('requires recent verification before setting a social-only account password', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      passwordEncrypted: null,
      passwordEncryptionMethod: null,
    });
    mockedLibraries.verificationStatuses.checkVerificationStatus.mockRejectedValueOnce(
      new RequestError({ code: 'session.verification_session_not_found', status: 401 })
    );

    const response = await meRequest.post('/password').send({ password: 'Password123' });

    expect(response.status).toBe(401);
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('allows a verified social-only account to set its first password and revokes old credentials', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      passwordEncrypted: null,
      passwordEncryptionMethod: null,
    });

    const response = await meRequest.post('/password').send({ password: 'Password123' });

    expect(response.status).toBe(204);
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).toHaveBeenCalledWith(
      mockUser.id,
      null
    );
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(expect.anything(), mockUser.id, {
      keepSessionUid: undefined,
    });
  });

  it('rejects an MFA user password change without an existing-second-factor record', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });

    const response = await meRequest.post('/password').send({ password: 'Password123' });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'verification_record.permission_denied' });
    expect(mockedLibraries.verificationStatuses.checkVerificationStatus).not.toHaveBeenCalled();
    expect(
      mockedQueries.verificationRecords.findActiveVerificationRecordById
    ).not.toHaveBeenCalled();
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('allows an MFA user with a verified existing TOTP record to change password', async () => {
    const record = {
      id: 'verification-record-id',
      userId: mockUser.id,
      data: { type: VerificationType.TOTP, userId: mockUser.id, verified: true },
      expiresAt: Date.now() + 60_000,
    };
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValueOnce(
      record
    );
    mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId.mockResolvedValueOnce(
      record
    );

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBe(204);
    expect(mockedQueries.verificationRecords.findActiveVerificationRecordById).toHaveBeenCalledWith(
      'verification-record-id'
    );
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).toHaveBeenCalledWith('verification-record-id', mockUser.id);
    expect(assertFirstPartyClient).toHaveBeenCalledWith(
      tenantContext.queries,
      'first-party-client',
      { requireClientId: true }
    );
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId.mock
        .invocationCallOrder[0]!
    ).toBeLessThan(mockedQueries.users.updateUserById.mock.invocationCallOrder[0]!);
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(expect.anything(), mockUser.id, {
      keepSessionUid: undefined,
    });
    expect(mockedQueries.users.updateUserById.mock.invocationCallOrder[0]!).toBeLessThan(
      revokeUserSessionsAndGrants.mock.invocationCallOrder[0]!
    );
  });

  it('rejects a second-factor record belonging to another user', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValueOnce({
      id: 'verification-record-id',
      userId: 'other-user',
      data: { type: VerificationType.TOTP, userId: 'other-user', verified: true },
      expiresAt: Date.now() + 60_000,
    });

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBe(401);
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('does not accept a pending TOTP binding as an existing second factor', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValueOnce({
      id: 'verification-record-id',
      userId: mockUser.id,
      data: {
        type: VerificationType.TOTP,
        userId: mockUser.id,
        secret: 'pending-secret',
        verified: true,
      },
      expiresAt: Date.now() + 60_000,
    });

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBe(401);
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('rejects a third-party caller before reading or consuming the record', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBe(403);
    expect(
      mockedQueries.verificationRecords.findActiveVerificationRecordById
    ).not.toHaveBeenCalled();
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('does not consume an expired or missing verification record', async () => {
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    // A missing or expired record resolves to nothing.
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockImplementationOnce(
      async () => null
    );

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBe(401);
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('does not consume a valid record when password policy validation fails', async () => {
    const record = {
      id: 'verification-record-id',
      userId: mockUser.id,
      data: { type: VerificationType.TOTP, userId: mockUser.id, verified: true },
      expiresAt: Date.now() + 60_000,
    };
    mockedQueries.users.findUserById.mockResolvedValueOnce({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValueOnce(
      record
    );
    mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId.mockResolvedValueOnce(
      record
    );
    checkPasswordPolicyForUser.mockRejectedValueOnce(new RequestError('password.rejected'));

    const response = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body).toMatchObject({ code: 'password.rejected' });
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
    expect(mockedQueries.users.updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('allows a captured MFA record to change the password only once', async () => {
    const record = {
      id: 'verification-record-id',
      userId: mockUser.id,
      data: { type: VerificationType.TOTP, userId: mockUser.id, verified: true },
      expiresAt: Date.now() + 60_000,
    };
    mockedQueries.users.findUserById.mockResolvedValue({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValue(record);
    mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce(null);

    const firstResponse = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password123' });
    const replayResponse = await meRequest
      .post('/password')
      .set(verificationRecordIdHeader, 'verification-record-id')
      .send({ password: 'Password456' });

    expect(firstResponse.status).toBe(204);
    expect(replayResponse.status).toBe(401);
    expect(replayResponse.body).toMatchObject({ code: 'verification_record.permission_denied' });
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).toHaveBeenCalledTimes(2);
    expect(mockedQueries.users.updateUserById).toHaveBeenCalledTimes(1);
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledTimes(1);
  });

  it('allows only one concurrent request to consume the same MFA record', async () => {
    const record = {
      id: 'verification-record-id',
      userId: mockUser.id,
      data: { type: VerificationType.TOTP, userId: mockUser.id, verified: true },
      expiresAt: Date.now() + 60_000,
    };
    mockedQueries.users.findUserById.mockResolvedValue({
      ...mockUser,
      mfaVerifications: [mockUserTotpMfaVerification],
    });
    mockedQueries.verificationRecords.findActiveVerificationRecordById.mockResolvedValue(record);
    mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce(null);

    const [firstResponse, secondResponse] = await Promise.all([
      meRequest
        .post('/password')
        .set(verificationRecordIdHeader, 'verification-record-id')
        .send({ password: 'Password123' }),
      meRequest
        .post('/password')
        .set(verificationRecordIdHeader, 'verification-record-id')
        .send({ password: 'Password456' }),
    ]);

    expect(
      [firstResponse.status, secondResponse.status].slice().sort((left, right) => left - right)
    ).toEqual([204, 401]);
    expect(
      mockedQueries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).toHaveBeenCalledTimes(2);
    expect(mockedQueries.users.updateUserById).toHaveBeenCalledTimes(1);
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledTimes(1);
  });
});
/* eslint-enable max-lines */
