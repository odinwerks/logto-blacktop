import { LogtoAcr, type User } from '@logto/schemas';
import type { ExtendableContext } from 'koa';

import RequestError from '#src/errors/RequestError/index.js';
import {
  buildInsufficientUserAuthenticationChallenge,
  isSecondFactorVerified,
} from '#src/middleware/koa-auth/authentication-context.js';
import type { WithAuthContext } from '#src/middleware/koa-auth/types.js';
import assertThat from '#src/utils/assert-that.js';

/** The context of an Account API operation that requires recent user authentication. */
type IdentityVerificationContext = WithAuthContext & ExtendableContext;

/**
 * Reject the request unless `isVerified`, advertising the RFC 9470 challenge that asks a
 * first-party client for the missing authentication class. A third-party application can neither
 * reach a step-up for this user nor gain Account API permissions, so it is not sent through a
 * reauthentication it cannot complete.
 */
const assertVerifiedWithChallenge = (
  ctx: IdentityVerificationContext,
  isVerified: boolean,
  requiredAcr: LogtoAcr
) => {
  if (!isVerified && ctx.auth.isFirstPartyClient) {
    // Advertise the same tenant window the request was evaluated against, so the client starts a
    // step-up that actually satisfies the policy.
    ctx.set(
      'WWW-Authenticate',
      buildInsufficientUserAuthenticationChallenge(
        ctx.auth.maximumAuthenticationAgeInSeconds,
        requiredAcr
      )
    );
  }

  assertThat(
    isVerified,
    new RequestError({ code: 'verification_record.permission_denied', status: 401 })
  );
};

/**
 * Assert that the request carries recent user authentication, as `koaOidcAuth` recorded it: a
 * qualifying OIDC authentication context on the access token, or a valid `logto-verification-id`
 * verification record. Throws a 401 `verification_record.permission_denied` error otherwise.
 */
export const assertIdentityVerified = (ctx: IdentityVerificationContext) => {
  assertVerifiedWithChallenge(ctx, Boolean(ctx.auth.identityVerified), LogtoAcr.FirstFactor);
};

/**
 * Assert that the request also proved a second factor: either the access token's authentication
 * context reached the `mfa` class within the tenant's freshness window, or a first-party client
 * presented a verified existing-factor second-factor verification record (TOTP, backup code, or
 * WebAuthn authentication). A first-factor record (password, email or phone code) never satisfies
 * this, so a stolen first-party token cannot replace, add or remove the factors or change
 * sensitive credentials of a user who has MFA enrolled.
 */
export const assertSecondFactorVerified = (ctx: IdentityVerificationContext) => {
  assertVerifiedWithChallenge(
    ctx,
    Boolean(ctx.auth.identityVerified) && isSecondFactorVerified(ctx.auth),
    LogtoAcr.Mfa
  );
};

/**
 * {@link assertSecondFactorVerified} for sensitive account routes (MFA factor management,
 * password, primary email/phone, session/grant revocation, and PAT creation). A user who has no
 * factor enrolled cannot prove a second factor, so they only need recent authentication and stay
 * able to set their first one; requiring it unconditionally would lock them out of enrolment.
 */
export const assertSecondFactorVerifiedIfMfaEnrolled = (
  ctx: IdentityVerificationContext,
  user: Pick<User, 'mfaVerifications'>
) => {
  if (user.mfaVerifications.length === 0) {
    assertIdentityVerified(ctx);
    return;
  }

  assertSecondFactorVerified(ctx);
};
