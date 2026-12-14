import { TemplateType } from '@logto/connector-kit';
import { LogtoAcr, VerificationType } from '@logto/schemas';
import type { MiddlewareType } from 'koa';
import type { IRouterParamContext } from 'koa-router';

import RequestError from '#src/errors/RequestError/index.js';
import {
  verificationRecordDataGuard,
  buildVerificationRecord,
  type VerificationRecord,
} from '#src/routes/experience/classes/verifications/index.js';
import type Libraries from '#src/tenants/Libraries.js';
import type Queries from '#src/tenants/Queries.js';
import type TenantContext from '#src/tenants/TenantContext.js';
import { isFirstPartyClient } from '#src/utils/assert-first-party-client.js';
import assertThat from '#src/utils/assert-that.js';

import {
  markSecondFactorVerified,
  satisfiesAuthenticationContextPolicy,
} from './authentication-context.js';
import { verificationRecordIdHeader } from './constants.js';
import { type WithAuthContext } from './types.js';
import { extractBearerTokenFromHeaders } from './utils.js';

const isFirstFactorPermissionVerificationRecord = (record: VerificationRecord): boolean => {
  if (!record.isVerified) {
    return false;
  }

  switch (record.type) {
    case VerificationType.Password: {
      return true;
    }
    case VerificationType.EmailVerificationCode:
    case VerificationType.PhoneVerificationCode: {
      return record.templateType === TemplateType.UserPermissionValidation;
    }
    default: {
      return false;
    }
  }
};

/**
 * Only verified proofs of an *existing* strong second factor satisfy second-factor step-up:
 * - TOTP: existing factor only (`!record.isNewBindMfaVerification`, i.e. no pending `secret`).
 * - BackupCode: consumed existing code only (`record.toJson().backupCodes === undefined`, i.e.
 *   not a freshly generated list).
 * - WebAuthn: authentication of an existing passkey only (`!record.isNewBindMfaVerification` and
 *   `Boolean(record.authenticationChallenge)`). A WebAuthn *registration* record MUST NEVER pass
 *   (prevents GHSA-q4h3-38gc-4p4j regression).
 * - Password, EmailVerificationCode, PhoneVerificationCode, Social, EnterpriseSso, SignInPasskey,
 *   OneTimeToken, NewPasswordIdentity MUST NEVER return true here.
 */
const isSecondFactorPermissionVerificationRecord = (record: VerificationRecord): boolean => {
  if (!record.isVerified) {
    return false;
  }

  switch (record.type) {
    case VerificationType.TOTP: {
      return !record.isNewBindMfaVerification;
    }
    case VerificationType.BackupCode: {
      return record.toJson().backupCodes === undefined;
    }
    case VerificationType.WebAuthn: {
      return !record.isNewBindMfaVerification && Boolean(record.authenticationChallenge);
    }
    default: {
      return false;
    }
  }
};

type VerificationRecordResult = {
  identityVerified: boolean;
  secondFactorVerified: boolean;
};

const unverifiedRecordResult: VerificationRecordResult = {
  identityVerified: false,
  secondFactorVerified: false,
};

/**
 * Checks whether the verification record exists, belongs to the given user, and can be used for
 * user permission verification (first-factor or second-factor step-up). A qualifying record is
 * consumed atomically; only the request whose delete returns the row receives verification.
 */
const getVerificationRecordResultById = async ({
  id,
  queries,
  libraries,
  userId,
  isFirstPartyClient,
}: {
  id: string;
  queries: Queries;
  libraries: Libraries;
  userId: string;
  isFirstPartyClient: boolean;
}): Promise<VerificationRecordResult> => {
  const record = await queries.verificationRecords.findActiveVerificationRecordById(id);
  if (record?.userId !== userId) {
    return unverifiedRecordResult;
  }

  const result = verificationRecordDataGuard.safeParse({
    ...record.data,
    id: record.id,
  });

  if (!result.success) {
    return unverifiedRecordResult;
  }

  const instance = buildVerificationRecord(libraries, queries, result.data);
  const secondFactorVerified = isSecondFactorPermissionVerificationRecord(instance);
  const identityVerified =
    secondFactorVerified || isFirstFactorPermissionVerificationRecord(instance);

  if (!identityVerified) {
    return unverifiedRecordResult;
  }

  // A third-party caller cannot use this record for step-up. Preserve the existing identity flag
  // without letting a failed third-party attempt consume the user's valid record.
  if (!isFirstPartyClient) {
    return { identityVerified, secondFactorVerified };
  }

  const consumedRecord =
    await queries.verificationRecords.consumeActiveVerificationRecordByIdAndUserId(id, userId);

  if (!consumedRecord) {
    return unverifiedRecordResult;
  }

  return { identityVerified, secondFactorVerified };
};

/**
 * Evaluate the OIDC authentication-context branch of `identityVerified`: the access token must
 * carry a Logto authentication context that satisfies the Account API policy under the tenant's
 * freshness window, and must have been issued to a first-party application.
 *
 * The caller's application is resolved here as well, even when the token's own context is already
 * insufficient: it decides whether the RFC 9470 challenge that the sensitive routes answer with
 * can help, and recording it keeps those routes from looking the application up again. A
 * third-party token never reads the tenant policy, because no context would let it operate on the
 * account here.
 *
 * `secondFactorVerified` additionally reports whether the same fresh context reached the `mfa`
 * class. Sensitive Account API routes require it from a user who has an MFA factor enrolled, so a
 * stolen first-factor-only token cannot replace or remove their factors.
 */
const getOidcIdentityVerification = async ({
  extra,
  queries,
  clientId,
}: {
  extra: unknown;
  queries: Queries;
  clientId?: string;
}): Promise<{
  identityVerified: boolean;
  secondFactorVerified: boolean;
  isFirstPartyClient: boolean;
  maximumAuthenticationAgeInSeconds?: number;
}> => {
  const isFirstParty = await isFirstPartyClient(queries, clientId);

  if (!isFirstParty) {
    return { identityVerified: false, secondFactorVerified: false, isFirstPartyClient: false };
  }

  const maximumAuthenticationAgeInSeconds =
    await queries.accountCenters.getMaximumAuthenticationAgeInSeconds();
  const now = Date.now();

  return {
    identityVerified: satisfiesAuthenticationContextPolicy(
      extra,
      maximumAuthenticationAgeInSeconds,
      now
    ),
    secondFactorVerified: satisfiesAuthenticationContextPolicy(
      extra,
      maximumAuthenticationAgeInSeconds,
      now,
      LogtoAcr.Mfa
    ),
    isFirstPartyClient: true,
    maximumAuthenticationAgeInSeconds,
  };
};

/**
 * Auth middleware for OIDC opaque token
 */
export default function koaOidcAuth<StateT, ContextT extends IRouterParamContext, ResponseBodyT>(
  tenant: TenantContext
): MiddlewareType<StateT, WithAuthContext<ContextT>, ResponseBodyT> {
  const authMiddleware: MiddlewareType<StateT, WithAuthContext<ContextT>, ResponseBodyT> = async (
    ctx,
    next
  ) => {
    const { request } = ctx;
    const accessTokenValue = extractBearerTokenFromHeaders(request.headers);
    const accessToken = await tenant.provider.AccessToken.find(accessTokenValue);

    assertThat(accessToken, new RequestError({ code: 'auth.unauthorized', status: 401 }));

    const { accountId, scopes, clientId, sessionUid } = accessToken;
    assertThat(accountId, new RequestError({ code: 'auth.unauthorized', status: 401 }));
    assertThat(scopes.has('openid'), new RequestError({ code: 'auth.forbidden', status: 403 }));

    // OIDC step-up authentication: a token minted by a recent qualifying authentication lets a
    // first-party application operate on the account without a separate verification record.
    const oidcVerification = await getOidcIdentityVerification({
      extra: accessToken.extra,
      queries: tenant.queries,
      clientId,
    });

    const verificationRecordId = request.headers[verificationRecordIdHeader];
    const recordVerification =
      typeof verificationRecordId === 'string'
        ? await getVerificationRecordResultById({
            id: verificationRecordId,
            queries: tenant.queries,
            libraries: tenant.libraries,
            userId: accountId,
            isFirstPartyClient: oidcVerification.isFirstPartyClient,
          })
        : unverifiedRecordResult;

    ctx.auth = {
      type: 'user',
      id: accountId,
      scopes,
      clientId,
      identityVerified: oidcVerification.identityVerified || recordVerification.identityVerified,
      sessionUid,
      isFirstPartyClient: oidcVerification.isFirstPartyClient,
      maximumAuthenticationAgeInSeconds: oidcVerification.maximumAuthenticationAgeInSeconds,
    };

    // First-party defense-in-depth: a third-party token can never gain second-factor authority.
    if (
      oidcVerification.secondFactorVerified ||
      (oidcVerification.isFirstPartyClient && recordVerification.secondFactorVerified)
    ) {
      markSecondFactorVerified(ctx.auth);
    }

    return next();
  };

  return authMiddleware;
}
