import {
  adminTenantId,
  getManagementApiResourceIndicator,
  PredefinedScope,
  type User,
  VerificationType,
} from '@logto/schemas';
import { createMockUtils } from '@logto/shared/esm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import Koa from 'koa';
import Router from 'koa-router';
import Sinon from 'sinon';
import request from 'supertest';

import {
  mockSignInExperience,
  mockUser,
  mockUserTotpMfaVerification,
} from '#src/__mocks__/index.js';
import { EnvSet } from '#src/env-set/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import { verificationRecordIdHeader } from '#src/middleware/koa-auth/constants.js';
import koaAuth, { type WithAuthContext } from '#src/middleware/koa-auth/index.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next, { type WithI18nContext } from '#src/middleware/koa-i18next.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import assertThat from '#src/utils/assert-that.js';

const { jest } = import.meta;
const { mockEsm, mockEsmWithActual } = createMockUtils(jest);

const revokeUserSessionsAndGrants = jest.fn();
mockEsm('#src/libraries/session/revoke-user.js', () => ({ revokeUserSessionsAndGrants }));

await mockEsmWithActual('#src/libraries/user.utils.js', () => ({
  encryptUserPassword: jest.fn().mockResolvedValue({
    passwordEncrypted: 'encrypted_password',
    passwordEncryptionMethod: mockUser.passwordEncryptionMethod,
  }),
}));

const checkPasswordPolicyForUser = jest.fn().mockResolvedValue([]);
await mockEsmWithActual('../utils/password.js', () => ({ checkPasswordPolicyForUser }));

const { privateKey, publicKey } = await generateKeyPair('ES256');
const publicJwk = {
  ...(await exportJWK(publicKey)),
  kid: 'test-key',
  alg: 'ES256',
  use: 'sig',
};
const issuer = 'https://logto.test/oidc';
const audience = getManagementApiResourceIndicator(adminTenantId, 'me');

const envSet = {
  tenantId: adminTenantId,
  // The koaAuth middleware wraps the admin tenant's issuer in an array itself.
  oidc: { publicJwks: [publicJwk], issuer },
} as unknown as EnvSet;

const firstPartyClientId = 'first-party-client';
const thirdPartyClientId = 'third-party-client';
const record = {
  id: 'verification-record-id',
  userId: mockUser.id,
  data: { type: VerificationType.TOTP, userId: mockUser.id, verified: true },
  expiresAt: Date.now() + 60_000,
};
const mfaUser: User = {
  ...mockUser,
  mfaVerifications: [mockUserTotpMfaVerification],
};

const findApplicationById = jest.fn();
const findActiveVerificationRecordById = jest.fn();
const consumeActiveVerificationRecordByIdAndUserId = jest.fn();
const updateUserById = jest.fn(async (_userId: string, data: Partial<User>) => ({
  ...mfaUser,
  ...data,
}));
const checkVerificationStatus = jest.fn();
const mockedQueries = {
  applications: { findApplicationById },
  users: { findUserById: jest.fn(async () => mfaUser), updateUserById },
  signInExperiences: {
    findDefaultSignInExperience: jest.fn(async () => mockSignInExperience),
  },
  verificationRecords: {
    findActiveVerificationRecordById,
    consumeActiveVerificationRecordByIdAndUserId,
  },
} satisfies Partial2<Queries>;
const mockedLibraries = {
  users: {
    checkIdentifierCollision: jest.fn(),
    verifyUserPassword: jest.fn(),
  },
  verificationStatuses: {
    createVerificationStatus: jest.fn(),
    checkVerificationStatus,
  },
};

const { default: meUserRoutes } = await import('./user.js');
const tenant = new MockTenant(undefined, mockedQueries, undefined, mockedLibraries);
const app = new Koa();
app.use(koaI18next());
app.use(koaErrorHandler());
const router = new Router<unknown, WithAuthContext & WithI18nContext>();
router.use(koaAuth(envSet, audience));
router.use(async (ctx, next) => {
  assertThat(ctx.auth.type === 'user', new RequestError({ code: 'auth.forbidden', status: 403 }));
  return next();
});
meUserRoutes(router, tenant);
app.use(router.routes()).use(router.allowedMethods());

const createToken = async (clientId?: string) =>
  new SignJWT({
    sub: mockUser.id,
    ...(clientId && { client_id: clientId }),
    scope: PredefinedScope.All,
  })
    .setProtectedHeader({ alg: 'ES256', kid: publicJwk.kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

const sendPasswordRequest = async (token: string) =>
  request(app.callback())
    .post('/password')
    .set('Authorization', `Bearer ${token}`)
    .set(verificationRecordIdHeader, record.id)
    .send({ password: 'Password123' });

describe('/me/password with real Management API JWT auth', () => {
  beforeAll(() => {
    Sinon.stub(EnvSet, 'values').value({
      ...EnvSet.values,
      isProduction: true,
      isIntegrationTest: false,
      developmentUserId: undefined,
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    findApplicationById.mockReset();
    findActiveVerificationRecordById.mockReset().mockResolvedValue(record);
    consumeActiveVerificationRecordByIdAndUserId.mockReset().mockResolvedValue(record);
    checkPasswordPolicyForUser.mockReset().mockResolvedValue([]);
  });

  afterAll(() => {
    Sinon.restore();
  });

  it('rejects a real third-party client token before reading or consuming a record', async () => {
    findApplicationById.mockResolvedValue({ id: thirdPartyClientId, isThirdParty: true });

    const response = await sendPasswordRequest(await createToken(thirdPartyClientId));

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'auth.third_party_application_forbidden' });
    expect(findApplicationById).toHaveBeenCalledWith(thirdPartyClientId);
    expect(findActiveVerificationRecordById).not.toHaveBeenCalled();
    expect(consumeActiveVerificationRecordByIdAndUserId).not.toHaveBeenCalled();
    expect(updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('fails closed when the verified JWT has no client ID', async () => {
    const response = await sendPasswordRequest(await createToken());

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'auth.third_party_application_forbidden' });
    expect(findApplicationById).not.toHaveBeenCalled();
    expect(findActiveVerificationRecordById).not.toHaveBeenCalled();
    expect(consumeActiveVerificationRecordByIdAndUserId).not.toHaveBeenCalled();
    expect(updateUserById).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('allows a real first-party client token and preserves single-use revocation behavior', async () => {
    findApplicationById.mockResolvedValue({ id: firstPartyClientId, isThirdParty: false });

    const response = await sendPasswordRequest(await createToken(firstPartyClientId));

    expect(response.status).toBe(204);
    expect(findApplicationById).toHaveBeenCalledWith(firstPartyClientId);
    expect(findActiveVerificationRecordById).toHaveBeenCalledWith(record.id);
    expect(consumeActiveVerificationRecordByIdAndUserId).toHaveBeenCalledWith(
      record.id,
      mockUser.id
    );
    expect(updateUserById).toHaveBeenCalledTimes(1);
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledTimes(1);
  });
});
