import { TemplateType } from '@logto/connector-kit';
import {
  AdditionalIdentifier,
  LogtoAcr,
  SignInIdentifier,
  VerificationType,
  defaultMaximumAuthenticationAgeInSeconds,
  type Application,
} from '@logto/schemas';
import { pickDefault } from '@logto/shared/esm';
import type { Context } from 'koa';
import type { IRouterParamContext } from 'koa-router';
import { Provider } from 'oidc-provider';
import Sinon from 'sinon';

import { mockApplication } from '#src/__mocks__/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import type Queries from '#src/tenants/Queries.js';
import { type Partial2 } from '#src/test-utils/tenant.js';
import { createContextWithRouteParameters } from '#src/utils/test-utils.js';

import { MockTenant } from '../../test-utils/tenant.js';

import { isSecondFactorVerified } from './authentication-context.js';
import { verificationRecordIdHeader } from './constants.js';
import type { WithAuthContext } from './index.js';

const { jest } = import.meta;

const provider = new Provider('https://logto.test');

const mockAccessToken = {
  accountId: 'fooUser',
  clientId: 'fooClient',
  scopes: new Set(['openid']),
};

const nowInSeconds = () => Math.floor(Date.now() / 1000);

const koaOidcAuth = await pickDefault(import('./koa-oidc-auth.js'));

const baseCtx = createContextWithRouteParameters();

const ctx: WithAuthContext<Context & IRouterParamContext> = {
  ...baseCtx,
  auth: {
    type: 'user',
    id: '',
    scopes: new Set(),
  },
};

const next = jest.fn();

/**
 * A tenant whose application lookup resolves the access token's client, so the OIDC branch can
 * tell a first-party application from a third-party one. `maximumAuthenticationAgeInSeconds`
 * overrides the account center's freshness window; without it the default applies.
 */
const createTenantWithApplication = (
  application: Partial<Application> | undefined,
  verificationRecordsData?: Record<string, unknown>,
  maximumAuthenticationAgeInSeconds?: number,
  recordUserId: string | undefined = mockAccessToken.accountId
) => {
  const record = {
    id: 'verification-record-id',
    userId: recordUserId,
    data: verificationRecordsData,
    expiresAt: Date.now() + 60_000,
  };

  return new MockTenant(provider, {
    applications: {
      findApplicationById: jest.fn(async () => {
        if (!application) {
          throw new RequestError({ code: 'entity.not_exists_with_id', status: 404 });
        }

        return { ...mockApplication, ...application };
      }),
    },
    accountCenters: {
      getMaximumAuthenticationAgeInSeconds: jest.fn(
        async () => maximumAuthenticationAgeInSeconds ?? defaultMaximumAuthenticationAgeInSeconds
      ),
    },
    ...(verificationRecordsData && {
      verificationRecords: {
        findActiveVerificationRecordById: jest.fn(async () => record),
        consumeActiveVerificationRecordByIdAndUserId: jest.fn(async () => record),
      },
    }),
  } as unknown as Partial2<Queries>);
};

/** A token whose client is the given first-party or third-party application. */
const buildAccessToken = (extra: unknown, clientId = mockAccessToken.clientId) => ({
  ...mockAccessToken,
  clientId,
  extra,
});

const runMiddleware = async (
  tenant: MockTenant,
  accessToken: unknown,
  verificationRecordId?: string
) => {
  ctx.request = {
    ...baseCtx.request,
    headers: {
      authorization: 'Bearer access_token',
      ...(verificationRecordId && { [verificationRecordIdHeader]: verificationRecordId }),
    },
  };
  Sinon.stub(provider.AccessToken, 'find').resolves(accessToken);
  await koaOidcAuth(tenant)(ctx, next);

  return ctx.auth;
};

describe('koaOidcAuth middleware with an OIDC authentication context', () => {
  beforeEach(() => {
    ctx.auth = {
      type: 'user',
      id: '',
      scopes: new Set(),
    };
    ctx.request = baseCtx.request;
  });

  afterEach(() => {
    Sinon.restore();
  });

  it.each([LogtoAcr.FirstFactor, LogtoAcr.Mfa])(
    'should set identityVerified for a first-party token with a fresh %s context',
    async (acr) => {
      const auth = await runMiddleware(
        createTenantWithApplication({ isThirdParty: false }),
        buildAccessToken({ acr, auth_time: nowInSeconds() })
      );

      expect(auth).toMatchObject({ identityVerified: true, isFirstPartyClient: true });
    }
  );

  it('should record the tenant window for the challenge', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }, undefined, 7200),
      buildAccessToken({ acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() })
    );

    expect(auth).toMatchObject({
      identityVerified: true,
      isFirstPartyClient: true,
      maximumAuthenticationAgeInSeconds: 7200,
    });
  });

  it('should accept a context that only satisfies a longer tenant window', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }, undefined, 7200),
      buildAccessToken({ acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() - 7000 })
    );

    expect(auth).toMatchObject({ identityVerified: true });
  });

  it('should reject a context that satisfies the default window but not a shorter tenant one', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }, undefined, 60),
      buildAccessToken({ acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() - 120 })
    );

    expect(auth).toMatchObject({
      identityVerified: false,
      isFirstPartyClient: true,
      maximumAuthenticationAgeInSeconds: 60,
    });
  });

  it.each([
    ['a stale authentication', { acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() - 601 }],
    [
      'a future authentication',
      // A minute ahead, so the assertion cannot race the clock while the middleware awaits its
      // application and policy lookups.
      { acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() + 60 },
    ],
    ['a missing `acr`', { auth_time: nowInSeconds() }],
    ['a malformed `acr`', { acr: 1, auth_time: nowInSeconds() }],
    ['a non-Logto `acr`', { acr: 'urn:example:acr:1fa', auth_time: nowInSeconds() }],
    ['a fractional `auth_time`', { acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() - 0.5 }],
    ['no authentication context', { some: 'claim' }],
    ['no extra at all', undefined],
  ])('should not set identityVerified with %s', async (_, extra) => {
    const auth = await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }),
      buildAccessToken(extra)
    );

    expect(auth).toMatchObject({ identityVerified: false });
  });

  it.each([
    ['a third-party application', { isThirdParty: true }],
    ['an application that cannot be resolved', undefined],
  ])('should not set identityVerified for %s, even with a fresh MFA context', async (_, app) => {
    const auth = await runMiddleware(
      createTenantWithApplication(app),
      buildAccessToken({ acr: LogtoAcr.Mfa, auth_time: nowInSeconds() })
    );

    expect(auth).toMatchObject({ identityVerified: false, isFirstPartyClient: false });
  });

  it('should not set identityVerified for a CIMD client with a fresh MFA context', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }),
      buildAccessToken(
        { acr: LogtoAcr.Mfa, auth_time: nowInSeconds() },
        'https://client.example.com/metadata.json'
      )
    );

    expect(auth).toMatchObject({ identityVerified: false, isFirstPartyClient: false });
  });

  it('should mark a second factor for a fresh first-party MFA context', async () => {
    await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }),
      buildAccessToken({ acr: LogtoAcr.Mfa, auth_time: nowInSeconds() })
    );

    expect(isSecondFactorVerified(ctx.auth)).toBe(true);
  });

  it('should not mark a second factor for a fresh first-factor-only context', async () => {
    await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }),
      buildAccessToken({ acr: LogtoAcr.FirstFactor, auth_time: nowInSeconds() })
    );

    expect(isSecondFactorVerified(ctx.auth)).toBe(false);
  });

  it('should not mark a second factor for a stale MFA context', async () => {
    await runMiddleware(
      createTenantWithApplication({ isThirdParty: false }),
      buildAccessToken({ acr: LogtoAcr.Mfa, auth_time: nowInSeconds() - 601 })
    );

    expect(isSecondFactorVerified(ctx.auth)).toBe(false);
  });

  it('should not mark a second factor from a legacy password verification record', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication(
        { isThirdParty: false },
        {
          type: VerificationType.Password,
          identifier: {
            type: AdditionalIdentifier.UserId,
            value: mockAccessToken.accountId,
          },
          verified: true,
        }
      ),
      buildAccessToken({ some: 'claim' }),
      'verification-record-id'
    );

    expect(auth).toMatchObject({ identityVerified: true });
    expect(isSecondFactorVerified(ctx.auth)).toBe(false);
  });

  it('should keep the legacy verification record path working', async () => {
    const auth = await runMiddleware(
      createTenantWithApplication(
        { isThirdParty: false },
        {
          type: VerificationType.Password,
          identifier: {
            type: AdditionalIdentifier.UserId,
            value: mockAccessToken.accountId,
          },
          verified: true,
        }
      ),
      buildAccessToken({ some: 'claim' }),
      'verification-record-id'
    );

    expect(auth).toMatchObject({ identityVerified: true });
  });

  it.each([
    [
      'a verified existing-factor TOTP verification record',
      {
        type: VerificationType.TOTP,
        userId: mockAccessToken.accountId,
        verified: true,
      },
    ],
    [
      'a verified redacted BackupCode verification record',
      {
        type: VerificationType.BackupCode,
        userId: mockAccessToken.accountId,
        code: '******',
      },
    ],
    [
      'a verified WebAuthn authentication record',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: true,
        authenticationChallenge: 'auth-challenge-1',
      },
    ],
  ])(
    'should set identityVerified and mark second factor for %s on a first-party client',
    async (_, recordData) => {
      const auth = await runMiddleware(
        createTenantWithApplication({ isThirdParty: false }, recordData),
        buildAccessToken({ some: 'claim' }),
        'verification-record-id'
      );

      expect(auth).toMatchObject({ identityVerified: true, isFirstPartyClient: true });
      expect(isSecondFactorVerified(ctx.auth)).toBe(true);
    }
  );

  it('allows only one concurrent use of a second-factor verification record', async () => {
    const recordData = {
      type: VerificationType.TOTP,
      userId: mockAccessToken.accountId,
      verified: true,
    };
    const tenant = createTenantWithApplication({ isThirdParty: false }, recordData);
    const consume = tenant.queries.verificationRecords
      .consumeActiveVerificationRecordByIdAndUserId as jest.Mock;
    consume
      .mockResolvedValueOnce({
        id: 'verification-record-id',
        userId: mockAccessToken.accountId,
        data: recordData,
        expiresAt: Date.now() + 60_000,
      })
      .mockResolvedValueOnce(null);
    Sinon.stub(provider.AccessToken, 'find').resolves(buildAccessToken({ some: 'claim' }));

    const createRequestContext = (): WithAuthContext<Context & IRouterParamContext> => ({
      ...baseCtx,
      request: {
        ...baseCtx.request,
        headers: {
          authorization: 'Bearer access_token',
          [verificationRecordIdHeader]: 'verification-record-id',
        },
      },
      auth: {
        type: 'user',
        id: '',
        scopes: new Set(),
      },
    });
    const firstCtx = createRequestContext();
    const secondCtx = createRequestContext();

    await Promise.all([
      koaOidcAuth(tenant)(firstCtx, next),
      koaOidcAuth(tenant)(secondCtx, next),
    ]);

    const authResults = [firstCtx.auth, secondCtx.auth];
    expect(authResults.filter((auth) => auth.identityVerified)).toHaveLength(1);
    expect(authResults.filter((auth) => isSecondFactorVerified(auth))).toHaveLength(1);
    expect(consume).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'EmailVerificationCode (UserPermissionValidation)',
      {
        type: VerificationType.EmailVerificationCode,
        identifier: { type: SignInIdentifier.Email, value: 'foo@logto.test' },
        templateType: TemplateType.UserPermissionValidation,
        verified: true,
      },
    ],
    [
      'PhoneVerificationCode (UserPermissionValidation)',
      {
        type: VerificationType.PhoneVerificationCode,
        identifier: { type: SignInIdentifier.Phone, value: '1234567890' },
        templateType: TemplateType.UserPermissionValidation,
        verified: true,
      },
    ],
  ])(
    'should set identityVerified but NOT second factor for %s',
    async (_, recordData) => {
      const auth = await runMiddleware(
        createTenantWithApplication({ isThirdParty: false }, recordData),
        buildAccessToken({ some: 'claim' }),
        'verification-record-id'
      );

      expect(auth).toMatchObject({ identityVerified: true });
      expect(isSecondFactorVerified(ctx.auth)).toBe(false);
    }
  );

  it.each([
    [
      'a TOTP new-bind record with a pending secret',
      {
        type: VerificationType.TOTP,
        userId: mockAccessToken.accountId,
        secret: 'JBSWY3DPEHPK3PXP',
        verified: true,
      },
    ],
    [
      'an unverified TOTP record',
      {
        type: VerificationType.TOTP,
        userId: mockAccessToken.accountId,
        verified: false,
      },
    ],
    [
      'a newly-generated BackupCode record',
      {
        type: VerificationType.BackupCode,
        userId: mockAccessToken.accountId,
        code: '******',
        backupCodes: ['code-1', 'code-2'],
      },
    ],
    [
      'an unverified BackupCode record',
      {
        type: VerificationType.BackupCode,
        userId: mockAccessToken.accountId,
      },
    ],
    [
      'a WebAuthn registration record',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: true,
        registrationChallenge: 'reg-challenge-1',
        registrationRpId: 'logto.test',
      },
    ],
    [
      'a WebAuthn record with both registrationChallenge and authenticationChallenge',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: true,
        registrationChallenge: 'reg-challenge-1',
        authenticationChallenge: 'auth-challenge-1',
      },
    ],
    [
      'a verified WebAuthn record missing authenticationChallenge',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: true,
      },
    ],
    [
      'an unverified WebAuthn authentication record',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: false,
        authenticationChallenge: 'auth-challenge-1',
      },
    ],
    [
      'a SignInPasskey verification record',
      {
        type: VerificationType.SignInPasskey,
        userId: mockAccessToken.accountId,
        verified: true,
        authenticationChallenge: 'auth-challenge-1',
      },
    ],
  ])(
    'should set neither identityVerified nor second factor for %s',
    async (_, recordData) => {
      const tenant = createTenantWithApplication({ isThirdParty: false }, recordData);
      const auth = await runMiddleware(
        tenant,
        buildAccessToken({ some: 'claim' }),
        'verification-record-id'
      );

      expect(auth).toMatchObject({ identityVerified: false });
      expect(isSecondFactorVerified(ctx.auth)).toBe(false);
      expect(
        tenant.queries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
      ).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'TOTP',
      {
        type: VerificationType.TOTP,
        userId: mockAccessToken.accountId,
        verified: true,
      },
    ],
    [
      'BackupCode',
      {
        type: VerificationType.BackupCode,
        userId: mockAccessToken.accountId,
        code: '******',
      },
    ],
    [
      'WebAuthn authentication',
      {
        type: VerificationType.WebAuthn,
        userId: mockAccessToken.accountId,
        verified: true,
        authenticationChallenge: 'auth-challenge-1',
      },
    ],
  ])(
    'should not mark second factor for a third-party client even with a verified %s record',
    async (_, recordData) => {
      const tenant = createTenantWithApplication({ isThirdParty: true }, recordData);
      const auth = await runMiddleware(
        tenant,
        buildAccessToken({ some: 'claim' }),
        'verification-record-id'
      );

      expect(auth).toMatchObject({ isFirstPartyClient: false });
      expect(isSecondFactorVerified(ctx.auth)).toBe(false);
      expect(
        tenant.queries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
      ).not.toHaveBeenCalled();
    }
  );

  it('should not verify identity or second factor when a 2FA record belongs to another user', async () => {
    const tenant = createTenantWithApplication(
      { isThirdParty: false },
      {
        type: VerificationType.TOTP,
        userId: 'otherUser',
        verified: true,
      },
      undefined,
      'otherUser'
    );
    const auth = await runMiddleware(
      tenant,
      buildAccessToken({ some: 'claim' }),
      'verification-record-id'
    );

    expect(auth).toMatchObject({ identityVerified: false });
    expect(isSecondFactorVerified(ctx.auth)).toBe(false);
    expect(
      tenant.queries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
  });

  it('should not verify identity or second factor when the verification record is expired or missing', async () => {
    const tenant = new MockTenant(provider, {
      applications: {
        findApplicationById: jest.fn(async () => ({ ...mockApplication, isThirdParty: false })),
      },
      accountCenters: {
        getMaximumAuthenticationAgeInSeconds: jest.fn(
          async () => defaultMaximumAuthenticationAgeInSeconds
        ),
      },
      verificationRecords: {
        findActiveVerificationRecordById: jest.fn(async () => undefined),
        consumeActiveVerificationRecordByIdAndUserId: jest.fn(),
      },
    } as unknown as Partial2<Queries>);

    const auth = await runMiddleware(
      tenant,
      buildAccessToken({ some: 'claim' }),
      'expired-record-id'
    );

    expect(auth).toMatchObject({ identityVerified: false });
    expect(isSecondFactorVerified(ctx.auth)).toBe(false);
    expect(
      tenant.queries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId
    ).not.toHaveBeenCalled();
  });
});
