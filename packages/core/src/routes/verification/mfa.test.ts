import {
  AdditionalIdentifier,
  MfaFactor,
  SentinelActivityAction,
  VerificationType,
} from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';
import fs from 'node:fs/promises';

import Router, { type IRouterParamContext } from 'koa-router';
import { type OpenAPIV3 } from 'openapi-types';
import { authenticator } from 'otplib';

import { mockUser, mockUserWebAuthnMfaVerification } from '#src/__mocks__/user.js';
import { mockWebAuthnVerificationPayload } from '#src/__mocks__/webauthn.js';
import RequestError from '#src/errors/RequestError/index.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import { expirationTime } from '#src/queries/verification-records.js';
import type { ManagementApiRouter, UserRouter } from '#src/routes/types.js';
import type Queries from '#src/tenants/Queries.js';
import type TenantContext from '#src/tenants/TenantContext.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { sensitiveDataMask } from '#src/utils/sensitive-data.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const assertFirstPartyClient = jest.fn(async () => undefined);
await mockEsmWithActual('#src/utils/assert-first-party-client.js', () => ({
  assertFirstPartyClient,
}));

const withSentinel = jest.fn(
  async (_options: unknown, verificationPromise: Promise<unknown>) => verificationPromise
);
await mockEsmWithActual('../experience/classes/libraries/sentinel-guard.js', () => ({
  withSentinel,
}));

const generateAuthenticationOptions = jest.fn(async () => ({
  challenge: 'auth-challenge-123',
  rpId: '127.0.0.1',
  timeout: 60_000,
  userVerification: 'required' as const,
  allowCredentials: [
    {
      id: mockUserWebAuthnMfaVerification.credentialId,
      type: 'public-key' as const,
      transports: ['internal' as const],
    },
  ],
}));

const verifyAuthenticationResponse = jest.fn(async () => ({
  verified: true,
  authenticationInfo: { newCounter: 3 },
}));

await mockEsmWithActual('@simplewebauthn/server', () => ({
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
}));

const userId = 'foo';
const totpSecret = authenticator.generateSecret();
const totpMfaId = 'totp-mfa-id';
const backupCodeMfaId = 'backup-code-mfa-id';
const rawBackupCode = 'ABCD1234EF';
const usedBackupCode = 'USED9999ZZ';

const findUserById = jest.fn();
const updateUserTotpMfaVerificationLastUsed = jest.fn();
const consumeUserBackupCode = jest.fn();
const updateUserById = jest.fn();

const insertVerificationRecordQuery = jest.fn(
  async (record: { id: string; userId?: string; data: unknown; expiresAt: number }) => record
);
const findActiveVerificationRecordById = jest.fn();
const updateVerificationRecordQuery = jest.fn(
  async ({ where, set }: { where: { id: string }; set: { data: unknown } }) => ({
    id: where.id,
    userId,
    data: set.data,
    expiresAt: Date.now() + 300_000,
  })
);
const deleteByIdAndUserId = jest.fn(async () => undefined);

const getMaximumAuthenticationAgeInSeconds = jest.fn(async () => 600);
const findDefaultAccountCenter = jest.fn(async () => ({
  webauthnRelatedOrigins: ['https://dashboard.example.com'],
}));

const mockedQueries = {
  users: {
    findUserById,
    updateUserTotpMfaVerificationLastUsed,
    consumeUserBackupCode,
    updateUserById,
  },
  verificationRecords: {
    insert: insertVerificationRecordQuery,
    findActiveVerificationRecordById,
    update: updateVerificationRecordQuery,
    deleteByIdAndUserId,
  },
  accountCenters: {
    getMaximumAuthenticationAgeInSeconds,
    findDefaultAccountCenter,
  },
} as unknown as Partial2<Queries>;

const tenantContext = new MockTenant(undefined, mockedQueries);

const mfaVerificationRoutes = await pickDefault(import('./mfa.js'));

const verificationRequest = createRequester({
  authedRoutes: [
    mfaVerificationRoutes as unknown as (
      router: ManagementApiRouter,
      tenant: TenantContext
    ) => void,
  ],
  middlewares: [koaI18next(), koaErrorHandler()],
  tenantContext,
});

beforeEach(() => {
  jest.clearAllMocks();
  assertFirstPartyClient.mockResolvedValue(undefined);
  withSentinel.mockImplementation(
    async (_options: unknown, verificationPromise: Promise<unknown>) => verificationPromise
  );
  getMaximumAuthenticationAgeInSeconds.mockResolvedValue(600);
  findDefaultAccountCenter.mockResolvedValue({
    webauthnRelatedOrigins: ['https://dashboard.example.com'],
  });
  insertVerificationRecordQuery.mockImplementation(
    async (record: { id: string; userId?: string; data: unknown; expiresAt: number }) => record
  );
  updateVerificationRecordQuery.mockImplementation(
    async ({ where, set }: { where: { id: string }; set: { data: unknown } }) => ({
      id: where.id,
      userId,
      data: set.data,
      expiresAt: Date.now() + 300_000,
    })
  );
  verifyAuthenticationResponse.mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 3 },
  });
});

describe('POST /verifications/totp/verify', () => {
  const mockUserWithTotp = (lastUsedTimeStep?: number) => ({
    ...mockUser,
    id: userId,
    mfaVerifications: [
      {
        id: totpMfaId,
        type: MfaFactor.TOTP,
        key: totpSecret,
        createdAt: '2024-01-01T00:00:00.000Z',
        ...(lastUsedTimeStep === undefined ? {} : { lastUsedTimeStep }),
      },
    ],
  });

  it('verifies a valid TOTP code, wraps in Sentinel without leaking code, and caps TTL', async () => {
    const code = authenticator.generate(totpSecret);
    findUserById.mockResolvedValueOnce(mockUserWithTotp());
    updateUserTotpMfaVerificationLastUsed.mockResolvedValueOnce(mockUserWithTotp());
    getMaximumAuthenticationAgeInSeconds.mockResolvedValueOnce(120);

    const before = Date.now();
    const response = await verificationRequest.post('/verifications/totp/verify').send({ code });
    const after = Date.now();

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      verificationRecordId: expect.any(String),
      expiresAt: expect.any(String),
    });

    expect(withSentinel).toHaveBeenCalledTimes(1);
    const sentinelOptions = withSentinel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sentinelOptions).toMatchObject({
      action: SentinelActivityAction.MfaTotp,
      identifier: { type: AdditionalIdentifier.UserId, value: userId },
      payload: { verificationId: response.body.verificationRecordId },
    });
    expect(JSON.stringify(sentinelOptions.payload)).not.toContain(code);

    expect(insertVerificationRecordQuery).toHaveBeenCalledTimes(1);
    const inserted = insertVerificationRecordQuery.mock.calls[0]?.[0] as {
      id: string;
      userId: string;
      data: Record<string, unknown>;
      expiresAt: number;
    };
    expect(inserted.userId).toBe(userId);
    expect(inserted.data).toEqual({
      type: VerificationType.TOTP,
      userId,
      verified: true,
    });
    expect(inserted.data.secret).toBeUndefined();
    expect(JSON.parse(JSON.stringify(inserted.data))).toEqual({
      type: VerificationType.TOTP,
      userId,
      verified: true,
    });
    expect(JSON.stringify(inserted.data)).not.toContain(code);
    // TTL capped to 120s (< default 600s)
    expect(inserted.expiresAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(inserted.expiresAt).toBeLessThanOrEqual(after + 120_000);
  });

  it('caps TTL at expirationTime when tenant max auth age is longer', async () => {
    const code = authenticator.generate(totpSecret);
    findUserById.mockResolvedValueOnce(mockUserWithTotp());
    updateUserTotpMfaVerificationLastUsed.mockResolvedValueOnce(mockUserWithTotp());
    getMaximumAuthenticationAgeInSeconds.mockResolvedValueOnce(3600);

    const before = Date.now();
    const response = await verificationRequest.post('/verifications/totp/verify').send({ code });
    const after = Date.now();

    expect(response.status).toBe(201);
    const inserted = insertVerificationRecordQuery.mock.calls[0]?.[0] as { expiresAt: number };
    expect(inserted.expiresAt).toBeGreaterThanOrEqual(before + expirationTime);
    expect(inserted.expiresAt).toBeLessThanOrEqual(after + expirationTime);
  });

  it('rejects third-party client with 403', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await verificationRequest
      .post('/verifications/totp/verify')
      .send({ code: '123456' });

    expect(response.status).toBe(403);
    expect(response.body).toHaveProperty('code', 'auth.third_party_application_forbidden');
    expect(withSentinel).not.toHaveBeenCalled();
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects wrong code with 400 and does not insert verification record', async () => {
    findUserById.mockResolvedValueOnce(mockUserWithTotp());

    const response = await verificationRequest
      .post('/verifications/totp/verify')
      .send({ code: '000000' });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.invalid_totp_code');
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects replayed TOTP code when lastUsedTimeStep rejects atomic update', async () => {
    const code = authenticator.generate(totpSecret);
    findUserById.mockResolvedValueOnce(mockUserWithTotp());
    updateUserTotpMfaVerificationLastUsed.mockResolvedValueOnce(null);

    const response = await verificationRequest.post('/verifications/totp/verify').send({ code });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.invalid_totp_code');
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects when user has no TOTP enrolled', async () => {
    findUserById.mockResolvedValueOnce({ ...mockUser, id: userId, mfaVerifications: [] });

    const response = await verificationRequest
      .post('/verifications/totp/verify')
      .send({ code: '123456' });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.invalid_totp_code');
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('surfaces Sentinel lockout (400) and IP rate limit (429)', async () => {
    findUserById.mockResolvedValue(mockUserWithTotp());

    withSentinel.mockImplementationOnce(async (_options, promise) => {
      await promise.catch(() => undefined);
      throw new RequestError('session.verification_blocked_too_many_attempts');
    });

    const lockedResponse = await verificationRequest
      .post('/verifications/totp/verify')
      .send({ code: '000000' });

    expect(lockedResponse.status).toBe(400);
    expect(lockedResponse.body).toHaveProperty(
      'code',
      'session.verification_blocked_too_many_attempts'
    );

    withSentinel.mockImplementationOnce(async (_options, promise) => {
      await promise.catch(() => undefined);
      throw new RequestError({ code: 'request.rate_limited', status: 429 });
    });

    const rateLimitedResponse = await verificationRequest
      .post('/verifications/totp/verify')
      .send({ code: '000000' });

    expect(rateLimitedResponse.status).toBe(429);
    expect(rateLimitedResponse.body).toHaveProperty('code', 'request.rate_limited');
  });
});

describe('POST /verifications/backup-code/verify', () => {
  const mockUserWithBackupCodes = () => ({
    ...mockUser,
    id: userId,
    mfaVerifications: [
      {
        id: backupCodeMfaId,
        type: MfaFactor.BackupCode,
        createdAt: '2024-01-01T00:00:00.000Z',
        codes: [
          { code: rawBackupCode },
          { code: usedBackupCode, usedAt: '2024-01-02T00:00:00.000Z' },
        ],
      },
    ],
  });

  it('consumes an unused backup code, redacts it before DB insert, and wraps in Sentinel', async () => {
    findUserById.mockResolvedValueOnce(mockUserWithBackupCodes());
    consumeUserBackupCode.mockResolvedValueOnce(mockUserWithBackupCodes());

    const response = await verificationRequest
      .post('/verifications/backup-code/verify')
      .send({ code: rawBackupCode });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      verificationRecordId: expect.any(String),
      expiresAt: expect.any(String),
    });

    expect(consumeUserBackupCode).toHaveBeenCalledWith(userId, backupCodeMfaId, rawBackupCode);

    expect(withSentinel).toHaveBeenCalledTimes(1);
    const sentinelOptions = withSentinel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sentinelOptions).toMatchObject({
      action: SentinelActivityAction.MfaBackupCode,
      identifier: { type: AdditionalIdentifier.UserId, value: userId },
      payload: { verificationId: response.body.verificationRecordId },
    });
    expect(JSON.stringify(sentinelOptions.payload)).not.toContain(rawBackupCode);

    expect(insertVerificationRecordQuery).toHaveBeenCalledTimes(1);
    const inserted = insertVerificationRecordQuery.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(inserted.data).toEqual({
      type: VerificationType.BackupCode,
      userId,
      code: sensitiveDataMask,
    });
    expect(JSON.stringify(inserted.data)).not.toContain(rawBackupCode);
  });

  it('rejects an already-used backup code with 400 and does not insert', async () => {
    findUserById.mockResolvedValueOnce(mockUserWithBackupCodes());

    const response = await verificationRequest
      .post('/verifications/backup-code/verify')
      .send({ code: usedBackupCode });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.invalid_backup_code');
    expect(consumeUserBackupCode).not.toHaveBeenCalled();
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects when backup code is consumed concurrently', async () => {
    findUserById.mockResolvedValueOnce(mockUserWithBackupCodes());
    consumeUserBackupCode.mockResolvedValueOnce(null);

    const response = await verificationRequest
      .post('/verifications/backup-code/verify')
      .send({ code: rawBackupCode });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.invalid_backup_code');
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects third-party client with 403', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await verificationRequest
      .post('/verifications/backup-code/verify')
      .send({ code: rawBackupCode });

    expect(response.status).toBe(403);
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });
});

describe('POST /verifications/web-authn/authentication', () => {
  it('generates authentication options for an enrolled passkey and inserts a pending record', async () => {
    findUserById.mockResolvedValueOnce({
      ...mockUser,
      id: userId,
      mfaVerifications: [mockUserWebAuthnMfaVerification],
    });
    getMaximumAuthenticationAgeInSeconds.mockResolvedValueOnce(180);

    const before = Date.now();
    const response = await verificationRequest.post('/verifications/web-authn/authentication');
    const after = Date.now();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      verificationRecordId: expect.any(String),
      authenticationOptions: {
        challenge: 'auth-challenge-123',
      },
      expiresAt: expect.any(String),
    });

    expect(insertVerificationRecordQuery).toHaveBeenCalledTimes(1);
    const inserted = insertVerificationRecordQuery.mock.calls[0]?.[0] as {
      userId: string;
      data: Record<string, unknown>;
      expiresAt: number;
    };
    expect(inserted.userId).toBe(userId);
    expect(inserted.data).toEqual({
      type: VerificationType.WebAuthn,
      userId,
      verified: false,
      authenticationChallenge: 'auth-challenge-123',
    });
    expect(inserted.data.registrationChallenge).toBeUndefined();
    expect(inserted.data.registrationRpId).toBeUndefined();
    expect(inserted.data.registrationInfo).toBeUndefined();
    expect(JSON.parse(JSON.stringify(inserted.data))).toEqual({
      type: VerificationType.WebAuthn,
      userId,
      verified: false,
      authenticationChallenge: 'auth-challenge-123',
    });
    expect(inserted.expiresAt).toBeGreaterThanOrEqual(before + 180_000);
    expect(inserted.expiresAt).toBeLessThanOrEqual(after + 180_000);
  });

  it('returns 400 when user has no WebAuthn passkeys enrolled', async () => {
    findUserById.mockResolvedValueOnce({
      ...mockUser,
      id: userId,
      mfaVerifications: [],
    });

    const response = await verificationRequest.post('/verifications/web-authn/authentication');

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.webauthn_verification_not_found');
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects third-party client with 403', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await verificationRequest.post('/verifications/web-authn/authentication');

    expect(response.status).toBe(403);
    expect(insertVerificationRecordQuery).not.toHaveBeenCalled();
  });
});

describe('POST /verifications/web-authn/authentication/verify', () => {
  const validPayload = {
    ...mockWebAuthnVerificationPayload,
    type: MfaFactor.WebAuthn,
    id: mockUserWebAuthnMfaVerification.credentialId,
  };

  it('verifies a valid assertion with related origins, wraps in Sentinel, and updates record', async () => {
    const verificationRecordId = 'webauthn-auth-record-id';
    findActiveVerificationRecordById.mockResolvedValueOnce({
      id: verificationRecordId,
      userId,
      expiresAt: Date.now() + 300_000,
      data: {
        type: VerificationType.WebAuthn,
        userId,
        verified: false,
        authenticationChallenge: 'auth-challenge-123',
      },
    });
    findUserById.mockResolvedValueOnce({
      ...mockUser,
      id: userId,
      mfaVerifications: [mockUserWebAuthnMfaVerification],
    });

    const response = await verificationRequest
      .post('/verifications/web-authn/authentication/verify')
      .send({
        verificationRecordId,
        payload: validPayload,
      });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      verificationRecordId,
      expiresAt: expect.any(String),
    });

    expect(withSentinel).toHaveBeenCalledTimes(1);
    expect(withSentinel.mock.calls[0]?.[0]).toMatchObject({
      action: SentinelActivityAction.WebAuthn,
      identifier: { type: AdditionalIdentifier.UserId, value: userId },
      payload: { verificationId: verificationRecordId },
    });

    expect(verifyAuthenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: 'auth-challenge-123',
        expectedOrigin: expect.arrayContaining(['https://dashboard.example.com']),
      })
    );

    expect(updateVerificationRecordQuery).toHaveBeenCalledWith({
      where: { id: verificationRecordId },
      set: {
        data: expect.objectContaining({
          type: VerificationType.WebAuthn,
          userId,
          verified: true,
          authenticationChallenge: 'auth-challenge-123',
        }),
      },
      jsonbMode: 'replace',
    });
  });

  it('rejects with verification_record.not_found when the record belongs to another user', async () => {
    findActiveVerificationRecordById.mockResolvedValueOnce({
      id: 'other-user-record',
      userId: 'other-user',
      expiresAt: Date.now() + 300_000,
      data: {
        type: VerificationType.WebAuthn,
        userId: 'other-user',
        verified: false,
        authenticationChallenge: 'auth-challenge-123',
      },
    });

    const response = await verificationRequest
      .post('/verifications/web-authn/authentication/verify')
      .send({
        verificationRecordId: 'other-user-record',
        payload: validPayload,
      });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'verification_record.not_found');
    expect(withSentinel).not.toHaveBeenCalled();
    expect(updateVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('returns 400 when given a WebAuthn registration record instead of authentication', async () => {
    findActiveVerificationRecordById.mockResolvedValueOnce({
      id: 'webauthn-reg-record',
      userId,
      expiresAt: Date.now() + 300_000,
      data: {
        type: VerificationType.WebAuthn,
        userId,
        verified: false,
        registrationChallenge: 'reg-challenge',
        registrationRpId: 'example.com',
      },
    });

    const response = await verificationRequest
      .post('/verifications/web-authn/authentication/verify')
      .send({
        verificationRecordId: 'webauthn-reg-record',
        payload: validPayload,
      });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.pending_info_not_found');
    expect(withSentinel).not.toHaveBeenCalled();
    expect(updateVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('returns 400 when re-submitting an already-verified authentication record', async () => {
    findActiveVerificationRecordById.mockResolvedValueOnce({
      id: 'webauthn-verified-record',
      userId,
      expiresAt: Date.now() + 300_000,
      data: {
        type: VerificationType.WebAuthn,
        userId,
        verified: true,
        authenticationChallenge: 'auth-challenge-123',
      },
    });

    const response = await verificationRequest
      .post('/verifications/web-authn/authentication/verify')
      .send({
        verificationRecordId: 'webauthn-verified-record',
        payload: validPayload,
      });

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('code', 'session.mfa.pending_info_not_found');
    expect(withSentinel).not.toHaveBeenCalled();
    expect(updateVerificationRecordQuery).not.toHaveBeenCalled();
  });

  it('rejects third-party client with 403', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await verificationRequest
      .post('/verifications/web-authn/authentication/verify')
      .send({
        verificationRecordId: 'any-id',
        payload: validPayload,
      });

    expect(response.status).toBe(403);
    expect(findActiveVerificationRecordById).not.toHaveBeenCalled();
  });
});

describe('DELETE /verifications/:verificationRecordId', () => {
  it('deletes a verification record scoped to the caller userId and returns 204', async () => {
    const response = await verificationRequest.delete('/verifications/record-123');

    expect(response.status).toBe(204);
    expect(deleteByIdAndUserId).toHaveBeenCalledTimes(1);
    expect(deleteByIdAndUserId).toHaveBeenCalledWith('record-123', userId);
  });

  it('rejects third-party client with 403', async () => {
    assertFirstPartyClient.mockRejectedValueOnce(
      new RequestError({ code: 'auth.third_party_application_forbidden', status: 403 })
    );

    const response = await verificationRequest.delete('/verifications/record-123');

    expect(response.status).toBe(403);
    expect(deleteByIdAndUserId).not.toHaveBeenCalled();
  });
});

describe('OpenAPI supplement for MFA verification routes', () => {
  it('assembles all 5 MFA verification paths with explicit operationIds', async () => {
    const { assembleSwaggerDocument, buildUserApiBaseDocument } = await import(
      '#src/routes/swagger/utils/documents.js'
    );
    const { buildRouterObjects, groupRoutesByPath } = await import(
      '#src/routes/swagger/utils/operation.js'
    );
    const verificationRoutes = await pickDefault(import('./index.js'));
    const router = new Router() as unknown as UserRouter;
    verificationRoutes(router, tenantContext);

    const routes = buildRouterObjects([router]);
    const { pathMap, tags } = groupRoutesByPath(routes);
    const supplement = JSON.parse(
      await fs.readFile(new URL('./index.openapi.json', import.meta.url), 'utf8')
    ) as OpenAPIV3.Document;
    const baseDocument = buildUserApiBaseDocument(pathMap, tags, 'http://logto.test');
    const document = assembleSwaggerDocument(
      [supplement],
      baseDocument,
      {} as IRouterParamContext
    );

    expect(document.paths['/api/verifications/totp/verify']?.post?.operationId).toBe(
      'VerifyVerificationByTotp'
    );
    expect(document.paths['/api/verifications/backup-code/verify']?.post?.operationId).toBe(
      'VerifyVerificationByBackupCode'
    );
    expect(
      document.paths['/api/verifications/web-authn/authentication']?.post?.operationId
    ).toBe('GenerateWebAuthnAuthenticationOptions');
    expect(
      document.paths['/api/verifications/web-authn/authentication/verify']?.post?.operationId
    ).toBe('VerifyWebAuthnAuthentication');
    expect(
      document.paths['/api/verifications/{verificationRecordId}']?.delete?.operationId
    ).toBe('DeleteVerificationRecord');
  });
});
