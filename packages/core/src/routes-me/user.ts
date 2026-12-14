import { emailRegEx, PasswordPolicyChecker, usernameRegEx } from '@logto/core-kit';
import { userInfoSelectFields, jsonObjectGuard, VerificationType } from '@logto/schemas';
import { conditional, pick } from '@silverhand/essentials';
import { literal, object, string } from 'zod';

import RequestError from '#src/errors/RequestError/index.js';
import { revokeUserSessionsAndGrants } from '#src/libraries/session/revoke-user.js';
import { buildUserPasswordPayloadFromPassword } from '#src/libraries/user.utils.js';
import { verificationRecordIdHeader } from '#src/middleware/koa-auth/constants.js';
import koaGuard from '#src/middleware/koa-guard.js';
import {
  buildVerificationRecord,
  type VerificationRecord,
  verificationRecordDataGuard,
} from '#src/routes/experience/classes/verifications/index.js';
import { assertFirstPartyClient } from '#src/utils/assert-first-party-client.js';
import assertThat from '#src/utils/assert-that.js';

import type { RouterInitArgs } from '../routes/types.js';
import { checkPasswordPolicyForUser } from '../utils/password.js';
import { assertUsernameAllowed } from '../utils/user.js';

import type { AuthedMeRouter } from './types.js';

/** Only a verified proof of an existing strong second factor can authorize an MFA user's change. */
const isSecondFactorVerificationRecord = (record: VerificationRecord): boolean => {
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

export default function userRoutes<T extends AuthedMeRouter>(
  ...[router, tenant]: RouterInitArgs<T>
) {
  const {
    queries: {
      users: { findUserById, updateUserById },
      signInExperiences: { findDefaultSignInExperience },
      verificationRecords: {
        findActiveVerificationRecordById,
        consumeActiveVerificationRecordByIdAndUserId,
      },
    },
    libraries: {
      users: { checkIdentifierCollision, verifyUserPassword },
      verificationStatuses: {
        createVerificationStatus,
        checkVerificationStatus,
        hasRecentVerificationStatus,
      },
    },
  } = tenant;

  const validateRecentSecondFactorVerification = async (
    userId: string,
    verificationRecordId: string | undefined
  ) => {
    const verificationDenied = new RequestError({
      code: 'verification_record.permission_denied',
      status: 401,
    });

    assertThat(verificationRecordId, verificationDenied);

    const record = await findActiveVerificationRecordById(verificationRecordId);
    assertThat(record, verificationDenied);
    assertThat(record.userId === userId, verificationDenied);

    const result = verificationRecordDataGuard.safeParse({ ...record.data, id: record.id });
    assertThat(result.success, verificationDenied);

    const verification = buildVerificationRecord(tenant.libraries, tenant.queries, result.data);
    assertThat(isSecondFactorVerificationRecord(verification), verificationDenied);

    return verificationRecordId;
  };

  router.get('/', async (ctx, next) => {
    const { id: userId } = ctx.auth;

    const user = await findUserById(userId);

    const responseData = {
      ...pick(user, ...userInfoSelectFields),
      ...conditional(user.passwordEncrypted && { hasPassword: Boolean(user.passwordEncrypted) }),
    };

    ctx.body = responseData;

    return next();
  });

  router.patch(
    '/',
    koaGuard({
      body: object({
        username: string().regex(usernameRegEx), // OSS only
        primaryEmail: string().regex(emailRegEx), // Cloud only
        name: string().or(literal('')).nullable(),
        avatar: string().url().or(literal('')).nullable(),
      }).partial(),
    }),
    async (ctx, next) => {
      const { id: userId } = ctx.auth;
      const { body } = ctx.guard;

      const user = await findUserById(userId);
      assertThat(!user.isSuspended, new RequestError({ code: 'user.suspended', status: 401 }));

      const { primaryEmail, username } = body;
      if (primaryEmail) {
        await assertFirstPartyClient(tenant.queries, ctx.auth.clientId, {
          requireClientId: true,
        });
        // Proof of the new address is necessary but must not be the only proof for changing an
        // existing account identifier. Otherwise a stolen /me token can verify an attacker email
        // and pivot the account into an MFA-less password reset.
        await checkVerificationStatus(userId, primaryEmail);
      }

      if (username !== undefined) {
        const { usernamePolicy } = await findDefaultSignInExperience();
        assertUsernameAllowed(usernamePolicy, username);
      }

      await checkIdentifierCollision(body, userId);

      if (primaryEmail) {
        const hasRecentAccountAuthentication = await hasRecentVerificationStatus(userId, [
          null,
          user.primaryEmail,
        ]);

        // Without a recent password or current-email proof, only an existing second factor can
        // authorize the change; it is consumed so it cannot be replayed.
        const verificationRecordId = await (async () => {
          if (hasRecentAccountAuthentication) {
            return;
          }

          assertThat(
            user.mfaVerifications.length > 0,
            new RequestError({ code: 'session.verification_failed', status: 422 })
          );

          return validateRecentSecondFactorVerification(
            userId,
            ctx.get(verificationRecordIdHeader)
          );
        })();

        if (verificationRecordId) {
          const consumedRecord = await consumeActiveVerificationRecordByIdAndUserId(
            verificationRecordId,
            userId
          );
          assertThat(
            consumedRecord,
            new RequestError({ code: 'verification_record.permission_denied', status: 401 })
          );
        }
      }

      const updatedUser = await updateUserById(userId, body);
      ctx.body = pick(updatedUser, ...userInfoSelectFields);

      return next();
    }
  );

  router.get('/custom-data', async (ctx, next) => {
    const { id: userId } = ctx.auth;
    const user = await findUserById(userId);
    assertThat(!user.isSuspended, new RequestError({ code: 'user.suspended', status: 401 }));

    ctx.body = user.customData;

    return next();
  });

  router.patch(
    '/custom-data',
    koaGuard({
      body: jsonObjectGuard,
      response: jsonObjectGuard,
    }),
    async (ctx, next) => {
      const { id: userId } = ctx.auth;
      const { body: customData } = ctx.guard;

      const user = await findUserById(userId);
      assertThat(!user.isSuspended, new RequestError({ code: 'user.suspended', status: 401 }));

      const updatedUser = await updateUserById(userId, {
        customData,
      });

      ctx.body = updatedUser.customData;

      return next();
    }
  );

  router.post(
    '/password/verify',
    koaGuard({
      body: object({ password: string() }),
    }),
    async (ctx, next) => {
      const { id: userId } = ctx.auth;
      const { password } = ctx.guard.body;

      await assertFirstPartyClient(tenant.queries, ctx.auth.clientId, {
        requireClientId: true,
      });
      const user = await findUserById(userId);
      assertThat(!user.isSuspended, new RequestError({ code: 'user.suspended', status: 401 }));

      await verifyUserPassword(user, password);
      await createVerificationStatus(userId, null);

      ctx.status = 204;

      return next();
    }
  );

  router.post(
    '/password',
    koaGuard({ body: object({ password: string().min(1) }), status: [204, 400, 401, 403] }),
    async (ctx, next) => {
      const { id: userId } = ctx.auth;
      const { password } = ctx.guard.body;

      const user = await findUserById(userId);

      assertThat(!user.isSuspended, new RequestError({ code: 'user.suspended', status: 401 }));

      // Setting a first password is also a credential change: a stolen Management API token must
      // not be enough. Every caller must be first-party; MFA users must prove an existing second
      // factor, not only a first factor.
      await assertFirstPartyClient(tenant.queries, ctx.auth.clientId, {
        requireClientId: true,
      });
      const verificationRecordId = await (async () => {
        if (user.mfaVerifications.length === 0) {
          await checkVerificationStatus(userId, null);
          return;
        }

        return validateRecentSecondFactorVerification(userId, ctx.get(verificationRecordIdHeader));
      })();

      const signInExperience = await findDefaultSignInExperience();
      const passwordPolicyChecker = new PasswordPolicyChecker(signInExperience.passwordPolicy);
      const issues = await checkPasswordPolicyForUser(passwordPolicyChecker, password, user);

      if (issues.length > 0) {
        throw new RequestError('password.rejected', { issues });
      }

      const passwordPayload = await buildUserPasswordPayloadFromPassword(password);

      // Consume only after every request validation and password hash has succeeded. The
      // id/user/expiry-constrained delete makes replay and concurrent second use fail closed.
      if (verificationRecordId) {
        const consumedRecord = await consumeActiveVerificationRecordByIdAndUserId(
          verificationRecordId,
          userId
        );
        assertThat(
          consumedRecord,
          new RequestError({ code: 'verification_record.permission_denied', status: 401 })
        );
      }

      await updateUserById(userId, passwordPayload);

      // Management API JWT auth does not expose the backing OIDC session UID, so this normally
      // revokes every session. If the auth context supplies one, keep only that browser.
      await revokeUserSessionsAndGrants(tenant.queries, userId, {
        keepSessionUid: ctx.auth.sessionUid,
      });

      ctx.status = 204;

      return next();
    }
  );
}
