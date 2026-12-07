/**
 * @file The Account API's authentication-context policy: the OIDC authentication context an access
 * token must carry for a sensitive Account API operation to count as identity-verified, and the
 * RFC 9470 challenge that asks a first-party client for one when the context is missing or stale.
 *
 * The freshness window is the tenant's account center setting
 * (`account_centers.maximum_authentication_age_in_seconds`), not a constant: see
 * `findDefaultAccountCenter` in `queries/account-center.ts`.
 *
 * @see {@link https://www.rfc-editor.org/rfc/rfc9470.html | RFC 9470 OAuth 2.0 Step Up Authentication Challenge Protocol}
 */
import { LogtoAcr, acrSatisfies, defaultMaximumAuthenticationAgeInSeconds } from '@logto/schemas';
import { z } from 'zod';

/**
 * The authentication context token claims, as `getExtraTokenClaimsForAuthenticationContext` writes
 * them to an opaque access token's `extra` (and as the equivalent JWT access-token claims). Parsed
 * strictly: a claim of the wrong type, a missing `acr`, or a fractional `auth_time` fails the
 * policy instead of being coerced.
 */
const authenticationContextGuard = z.object({
  acr: z.string(),
  auth_time: z.number().int(),
});

/** The class a caller must reach to operate on its own account. `mfa` satisfies `1fa`. */
const requiredAcr = LogtoAcr.FirstFactor;

/**
 * The auth contexts that proved a second factor for this request — either through an OIDC access
 * token whose authentication context reached the `mfa` class within the tenant's freshness window,
 * or through a verified existing-factor second-factor verification record (TOTP, backup code, or
 * WebAuthn authentication) presented by a first-party client. A `WeakSet` keeps the marker out of
 * the serialized `ctx.auth` contract; `koaOidcAuth` assigns a fresh object per request, so the
 * marker is scoped to the request that middleware evaluated.
 */
const secondFactorVerifiedAuthContexts = new WeakSet<object>();

/**
 * Record that the request proved a second factor (via OIDC `mfa` or a verified existing-factor
 * second-factor verification record).
 */
export const markSecondFactorVerified = (auth: object) => {
  secondFactorVerifiedAuthContexts.add(auth);
};

/**
 * Whether the request proved a second factor — either via an OIDC access token with a fresh `mfa`
 * authentication context or via a verified existing-factor second-factor verification record on a
 * first-party client. Only `koaOidcAuth` sets this; a first-factor-only verification record
 * (password, email or phone code) never does, so a first-factor proof alone cannot stand in for an
 * MFA-enrolled user's second factor.
 */
export const isSecondFactorVerified = (auth: object) =>
  secondFactorVerifiedAuthContexts.has(auth);

/**
 * Whether the last user authentication is recent enough for the tenant's authentication policy.
 * `authTime` is in seconds, as OpenID Connect Core defines `auth_time`; token issuance time (`iat`)
 * never substitutes for it, since a refreshed token carries the original authentication event.
 */
export const isAuthenticationContextFresh = (
  authTime: number,
  maximumAuthenticationAgeInSeconds: number,
  now = Date.now()
) => {
  const ageInSeconds = now / 1000 - authTime;

  // A timestamp in the future is not a recent authentication either.
  return ageInSeconds >= 0 && ageInSeconds <= maximumAuthenticationAgeInSeconds;
};

/**
 * Whether the token's authentication context satisfies the Account API policy under the tenant's
 * freshness window. The caller's application is checked separately: no context, however strong,
 * lets a third-party application operate on the account here.
 *
 * `required` defaults to `1fa`. Sensitive routes pass `mfa` for a user who has an MFA factor
 * enrolled, so a first-factor-only authentication is not enough to change their factors.
 */
export const satisfiesAuthenticationContextPolicy = (
  extra: unknown,
  maximumAuthenticationAgeInSeconds: number,
  now = Date.now(),
  required: LogtoAcr = requiredAcr
) => {
  const result = authenticationContextGuard.safeParse(extra);

  return (
    result.success &&
    acrSatisfies(result.data.acr, required) &&
    isAuthenticationContextFresh(result.data.auth_time, maximumAuthenticationAgeInSeconds, now)
  );
};

/** Escape a value that is embedded in an HTTP `quoted-string`, per RFC 9110. */
export const escapeQuotedString = (value: string) =>
  value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');

/**
 * Build the RFC 9470 `WWW-Authenticate` challenge for a sensitive request that lacks recent user
 * authentication, so a client can retry through a step-up instead of the legacy verification
 * record. `max_age` carries the same tenant policy the request was rejected by, so the client and
 * the server agree on the required window. `required` is `mfa` on routes that reject an
 * MFA-enrolled user's first-factor-only authentication, so the client asks for a second factor.
 * The JSON body of the error response is unchanged.
 */
export const buildInsufficientUserAuthenticationChallenge = (
  maximumAuthenticationAgeInSeconds = defaultMaximumAuthenticationAgeInSeconds,
  required: LogtoAcr = requiredAcr
) => {
  const parameters: Array<[string, string]> = [
    ['error', 'insufficient_user_authentication'],
    ['error_description', 'Recent user authentication is required'],
    ['acr_values', required],
    ['max_age', maximumAuthenticationAgeInSeconds.toString()],
  ];

  return `Bearer ${parameters
    .map(([key, value]) => `${key}="${escapeQuotedString(value)}"`)
    .join(', ')}`;
};
