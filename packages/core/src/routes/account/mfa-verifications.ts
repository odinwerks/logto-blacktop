/* eslint-disable max-lines */
import { UserScope } from '@logto/core-kit';
import {
  VerificationType,
  isVerificationCodeMfaFactor,
  MfaFactor,
  AccountCenterControlValue,
  userMfaVerificationResponseGuard,
} from '@logto/schemas';
import { generateStandardId } from '@logto/shared';
import { conditional } from '@silverhand/essentials';
import { z } from 'zod';

import RequestError from '#src/errors/RequestError/index.js';
import { revokeUserSessionsAndGrants } from '#src/libraries/session/revoke-user.js';
import { buildUpdatedUserLogtoConfig } from '#src/libraries/user-logto-config.js';
import {
  generateBackupCodes,
  validateBackupCodes,
} from '#src/libraries/verification-helpers/backup-code-validation.js';
import {
  generateTotpSecret,
  validateTotpSecret,
  validateTotpToken,
} from '#src/libraries/verification-helpers/totp-validation.js';
import { buildVerificationRecordByIdAndType } from '#src/libraries/verification.js';
import koaGuard from '#src/middleware/koa-guard.js';
import { assertFirstPartyClient } from '#src/utils/assert-first-party-client.js';
import assertThat from '#src/utils/assert-that.js';
import {
  createVerificationCodeMfaVerification,
  transpileUserMfaVerifications,
} from '#src/utils/user.js';

import type { UserRouter, RouterInitArgs } from '../types.js';

import { accountApiPrefix } from './constants.js';
import {
  assertIdentityVerified,
  assertSecondFactorVerifiedIfMfaEnrolled,
} from './utils/identity-verification.js';

export default function mfaVerificationsRoutes<T extends UserRouter>(
  ...[router, { queries, libraries }]: RouterInitArgs<T>
) {
  const {
    users: {
      updateUserById,
      updateUserWebAuthnMfaVerificationName,
      deleteUserMfaVerificationById,
      findUserById,
      findUserByWebAuthnCredential,
    },
    signInExperiences: { findDefaultSignInExperience },
  } = queries;

  router.get(
    `${accountApiPrefix}/mfa-verifications`,
    koaGuard({
      response: userMfaVerificationResponseGuard,
      status: [200, 400, 401],
    }),
    async (ctx, next) => {
      const { id: userId, scopes } = ctx.auth;
      const { fields } = ctx.accountCenter;

      assertThat(
        fields.mfa === AccountCenterControlValue.Edit ||
          fields.mfa === AccountCenterControlValue.ReadOnly,
        'account_center.field_not_enabled'
      );

      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );

      const user = await findUserById(userId);
      ctx.body = transpileUserMfaVerifications(user.mfaVerifications);

      return next();
    }
  );

  router.post(
    `${accountApiPrefix}/mfa-verifications`,
    koaGuard({
      body: z.discriminatedUnion('type', [
        z.object({
          type: z.literal(MfaFactor.WebAuthn),
          newIdentifierVerificationRecordId: z.string(),
          name: z.string().optional(),
        }),
        z.object({
          type: z.literal(MfaFactor.TOTP),
          secret: z.string(),
          code: z.string().optional(),
        }),
        z.object({
          type: z.literal(MfaFactor.BackupCode),
          codes: z.string().array(),
        }),
        z.object({ type: z.literal(MfaFactor.EmailVerificationCode) }),
        z.object({ type: z.literal(MfaFactor.PhoneVerificationCode) }),
      ]),
      status: [204, 400, 401, 403, 422],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;
      const { fields } = ctx.accountCenter;
      const isWebAuthn = ctx.guard.body.type === MfaFactor.WebAuthn;
      const passkeyControl = isWebAuthn ? (fields.passkey ?? fields.mfa) : fields.mfa;
      assertThat(
        passkeyControl === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      await assertFirstPartyClient(queries, clientId);

      const user = await findUserById(userId);
      // Adding a factor changes the account's MFA: a user who already has one must prove a second
      // factor, so a stolen first-factor-only token cannot enrol the attacker's own factor.
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);

      // Check sign in experience, if mfa factor is enabled
      const { mfa, passkeySignIn } = await findDefaultSignInExperience();
      const isFactorEnabled = isWebAuthn
        ? mfa.factors.includes(MfaFactor.WebAuthn) || passkeySignIn.enabled
        : mfa.factors.includes(ctx.guard.body.type);
      assertThat(isFactorEnabled, 'session.mfa.mfa_factor_not_enabled');

      switch (ctx.guard.body.type) {
        case MfaFactor.TOTP: {
          const { secret, code } = ctx.guard.body;

          // A user can only bind one TOTP factor
          assertThat(
            user.mfaVerifications.every(({ type }) => type !== MfaFactor.TOTP),
            new RequestError({
              code: 'user.totp_already_in_use',
              status: 422,
            })
          );

          // Check secret
          assertThat(validateTotpSecret(secret), 'user.totp_secret_invalid');

          // Verify TOTP code if provided
          if (code) {
            assertThat(
              validateTotpToken(secret, code),
              new RequestError({
                code: 'session.mfa.invalid_totp_code',
                status: 400,
              })
            );
          }

          const mfaVerifications = [
            ...user.mfaVerifications,
            {
              id: generateStandardId(),
              createdAt: new Date().toISOString(),
              type: MfaFactor.TOTP as const,
              key: secret,
            },
          ];
          const updatedUser = await updateUserById(userId, {
            mfaVerifications,
            logtoConfig: buildUpdatedUserLogtoConfig(user, { mfa: { enabled: true } }),
          });

          ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

          break;
        }
        case MfaFactor.BackupCode: {
          // A user can only bind one available backup code factor
          assertThat(
            user.mfaVerifications.every(
              (verification) =>
                verification.type !== MfaFactor.BackupCode ||
                verification.codes.every(({ usedAt }) => usedAt)
            ),
            new RequestError({
              code: 'user.backup_code_already_in_use',
              status: 422,
            })
          );
          assertThat(
            user.mfaVerifications.some(
              ({ type }) => type !== MfaFactor.BackupCode && !isVerificationCodeMfaFactor(type)
            ),
            new RequestError({
              code: 'session.mfa.backup_code_can_not_be_alone',
              status: 422,
            })
          );
          assertThat(
            validateBackupCodes(ctx.guard.body.codes),
            new RequestError({
              code: 'user.wrong_backup_code_format',
              status: 422,
            })
          );
          const { codes } = ctx.guard.body;
          // An exhausted backup-code factor cannot be managed, so replace it instead of
          // appending a second record that the row and management flow would have to disambiguate.
          const mfaVerifications = [
            ...user.mfaVerifications.filter(({ type }) => type !== MfaFactor.BackupCode),
            {
              id: generateStandardId(),
              createdAt: new Date().toISOString(),
              type: MfaFactor.BackupCode as const,
              codes: codes.map((code) => ({ code })),
            },
          ];
          const updatedUser = await updateUserById(userId, {
            mfaVerifications,
            logtoConfig: buildUpdatedUserLogtoConfig(user, { mfa: { enabled: true } }),
          });

          ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

          break;
        }
        case MfaFactor.WebAuthn: {
          const { newIdentifierVerificationRecordId, name } = ctx.guard.body;
          // Check new identifier
          const newVerificationRecord = await buildVerificationRecordByIdAndType({
            type: VerificationType.WebAuthn,
            id: newIdentifierVerificationRecordId,
            queries,
            libraries,
          });
          assertThat(newVerificationRecord.isVerified, 'verification_record.not_found');
          // The registration record must belong to the caller. Without this check an attacker
          // holding a token for their own account could submit a victim's record id and bind the
          // victim's pending credential to the attacker.
          assertThat(
            newVerificationRecord.userId === userId,
            new RequestError({ code: 'verification_record.permission_denied', status: 401 })
          );

          const bindMfa = newVerificationRecord.toBindMfa();

          // A WebAuthn credential can only be bound to one account: reject a replayed or shared
          // registration so the same authenticator cannot be attached twice.
          assertThat(
            !(await findUserByWebAuthnCredential(bindMfa.credentialId)),
            new RequestError({ code: 'session.mfa.webauthn_verification_failed', status: 400 })
          );

          const mfaVerifications = [
            ...user.mfaVerifications,
            {
              ...bindMfa,
              id: generateStandardId(),
              createdAt: new Date().toISOString(),
              name,
            },
          ];
          const updatedUser = await updateUserById(userId, {
            mfaVerifications,
            ...conditional(
              mfa.factors.includes(MfaFactor.WebAuthn) && {
                logtoConfig: buildUpdatedUserLogtoConfig(user, { mfa: { enabled: true } }),
              }
            ),
          });

          ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

          break;
        }
        default: {
          const updatedUser = await updateUserById(userId, {
            mfaVerifications: [
              ...user.mfaVerifications,
              createVerificationCodeMfaVerification(user, ctx.guard.body.type),
            ],
            logtoConfig: buildUpdatedUserLogtoConfig(user, { mfa: { enabled: true } }),
          });

          ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });
        }
      }

      ctx.status = 204;

      return next();
    }
  );

  router.put(
    `${accountApiPrefix}/mfa-verifications/totp`,
    koaGuard({
      body: z.object({
        secret: z.string(),
        code: z.string(),
      }),
      status: [204, 400, 401, 403],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;
      const { fields } = ctx.accountCenter;
      assertThat(
        fields.mfa === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      await assertFirstPartyClient(queries, clientId);

      const { mfa } = await findDefaultSignInExperience();
      assertThat(mfa.factors.includes(MfaFactor.TOTP), 'session.mfa.mfa_factor_not_enabled');

      const user = await findUserById(userId);
      // Replacing the TOTP factor is an MFA change: require a second factor from a user who has
      // one enrolled.
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);

      const { secret, code } = ctx.guard.body;

      assertThat(validateTotpSecret(secret), 'user.totp_secret_invalid');
      assertThat(
        validateTotpToken(secret, code),
        new RequestError({
          code: 'session.mfa.invalid_totp_code',
          status: 400,
        })
      );

      const totpVerification = {
        id: generateStandardId(),
        createdAt: new Date().toISOString(),
        type: MfaFactor.TOTP as const,
        key: secret,
      };

      const existingTotpVerification = user.mfaVerifications.find(
        ({ type }) => type === MfaFactor.TOTP
      );

      const mfaVerifications = existingTotpVerification
        ? user.mfaVerifications.map((mfaVerification) =>
            mfaVerification.id === existingTotpVerification.id ? totpVerification : mfaVerification
          )
        : [...user.mfaVerifications, totpVerification];

      const updatedUser = await updateUserById(userId, {
        mfaVerifications,
        logtoConfig: buildUpdatedUserLogtoConfig(user, { mfa: { enabled: true } }),
      });

      ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

      ctx.status = 204;

      return next();
    }
  );

  router.post(
    `${accountApiPrefix}/mfa-verifications/totp-secret/generate`,
    koaGuard({
      status: [200, 401, 403],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;
      await assertFirstPartyClient(queries, clientId);
      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      assertThat(
        ctx.accountCenter.fields.mfa === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      const user = await findUserById(userId);
      // The generated secret is the first half of a factor enrolment (`POST /mfa-verifications`
      // is the second) and must not be minted for an MFA-enrolled user who has only proved a first
      // factor.
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);

      const secret = generateTotpSecret();
      ctx.body = {
        secret,
      };

      return next();
    }
  );

  router.post(
    `${accountApiPrefix}/mfa-verifications/backup-codes/generate`,
    koaGuard({
      status: [200, 401, 403],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;
      await assertFirstPartyClient(queries, clientId);
      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      assertThat(
        ctx.accountCenter.fields.mfa === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      const user = await findUserById(userId);
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);

      const codes = generateBackupCodes();
      ctx.body = {
        codes,
      };

      return next();
    }
  );

  router.get(
    `${accountApiPrefix}/mfa-verifications/backup-codes`,
    koaGuard({
      // 400: the account center does not enable the MFA field.
      status: [200, 400, 401, 403, 404],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;

      await assertFirstPartyClient(queries, clientId);

      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );

      // Reading unused backup codes hands out a second factor, so honour the account-center
      // control for MFA and require a second factor from a user who has one enrolled.
      const { fields } = ctx.accountCenter;
      assertThat(
        fields.mfa === AccountCenterControlValue.Edit ||
          fields.mfa === AccountCenterControlValue.ReadOnly,
        'account_center.field_not_enabled'
      );

      const user = await findUserById(userId);
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);
      const backupCodeVerifications = user.mfaVerifications.filter(
        (verification) => verification.type === MfaFactor.BackupCode
      );
      // Legacy data can contain an exhausted record followed by a usable one. Prefer the usable
      // record so the management flow shows the codes that can actually be used.
      const backupCodeVerification =
        backupCodeVerifications.find(({ codes }) => codes.some(({ usedAt }) => !usedAt)) ??
        backupCodeVerifications[0];

      assertThat(
        backupCodeVerification,
        new RequestError({ code: 'verification_record.not_found', status: 404 })
      );

      ctx.body = {
        codes: backupCodeVerification.codes.map(({ code, usedAt }) => ({ code, usedAt })),
      };

      return next();
    }
  );

  // Update mfa verification name, only support webauthn
  router.patch(
    `${accountApiPrefix}/mfa-verifications/:verificationId/name`,
    koaGuard({
      params: z.object({
        verificationId: z.string(),
      }),
      body: z.object({
        name: z.string(),
      }),
      status: [200, 400, 401, 403],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId } = ctx.auth;
      assertIdentityVerified(ctx);
      const { name } = ctx.guard.body;
      const { fields } = ctx.accountCenter;
      const passkeyControl = fields.passkey ?? fields.mfa;
      assertThat(
        passkeyControl === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      await assertFirstPartyClient(queries, clientId);

      const user = await findUserById(userId);
      const mfaVerification = user.mfaVerifications.find(
        (mfaVerification) =>
          mfaVerification.id === ctx.guard.params.verificationId &&
          mfaVerification.type === MfaFactor.WebAuthn
      );
      assertThat(mfaVerification, 'verification_record.not_found');

      // Rename in place against the current row: rewriting the array read above could roll back a
      // concurrent WebAuthn counter advance or backup-code consumption.
      const updatedUser = await updateUserWebAuthnMfaVerificationName(
        userId,
        ctx.guard.params.verificationId,
        name
      );
      assertThat(updatedUser, 'verification_record.not_found');

      ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

      ctx.status = 200;

      return next();
    }
  );

  router.delete(
    `${accountApiPrefix}/mfa-verifications/:verificationId`,
    koaGuard({
      params: z.object({
        verificationId: z.string(),
      }),
      status: [204, 400, 401, 403],
    }),
    async (ctx, next) => {
      const { id: userId, scopes, clientId, sessionUid } = ctx.auth;
      assertThat(
        scopes.has(UserScope.Identities),
        new RequestError({ code: 'auth.unauthorized', status: 401 })
      );
      await assertFirstPartyClient(queries, clientId);

      const user = await findUserById(userId);
      // Removing a factor is an MFA change: a user who has one enrolled must prove a second
      // factor, so a stolen first-factor-only token cannot strip the victim's MFA.
      assertSecondFactorVerifiedIfMfaEnrolled(ctx, user);

      const mfaVerification = user.mfaVerifications.find(
        (mfaVerification) => mfaVerification.id === ctx.guard.params.verificationId
      );
      assertThat(mfaVerification, 'verification_record.not_found');

      const { fields } = ctx.accountCenter;
      const isWebAuthnVerification = mfaVerification.type === MfaFactor.WebAuthn;
      const deleteControl = isWebAuthnVerification ? (fields.passkey ?? fields.mfa) : fields.mfa;
      assertThat(
        deleteControl === AccountCenterControlValue.Edit,
        'account_center.field_not_editable'
      );

      // Remove the entry from the current row instead of writing back the stale array.
      const updatedUser = await deleteUserMfaVerificationById(
        userId,
        ctx.guard.params.verificationId
      );
      assertThat(updatedUser, 'verification_record.not_found');

      // The removed factor may have been what authorized the other sessions: revoke every other
      // session and grant, keeping only the browser that performed the change.
      await revokeUserSessionsAndGrants(queries, userId, { keepSessionUid: sessionUid });

      ctx.appendDataHookContext('User.Data.Updated', { user: updatedUser });

      ctx.status = 204;

      return next();
    }
  );
}
/* eslint-enable max-lines */
