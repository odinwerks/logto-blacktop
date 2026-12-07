import {
  AdditionalIdentifier,
  SentinelActivityAction,
  VerificationType,
  webAuthnAuthenticationOptionsGuard,
  webAuthnVerificationPayloadGuard,
} from '@logto/schemas';
import { z } from 'zod';

import koaGuard from '#src/middleware/koa-guard.js';
import { expirationTime } from '#src/queries/verification-records.js';
import type Queries from '#src/tenants/Queries.js';
import { assertFirstPartyClient } from '#src/utils/assert-first-party-client.js';
import assertThat from '#src/utils/assert-that.js';

import {
  buildVerificationRecordByIdAndType,
  insertVerificationRecord,
  updateVerificationRecord,
} from '../../libraries/verification.js';
import { withSentinel } from '../experience/classes/libraries/sentinel-guard.js';
import { BackupCodeVerification } from '../experience/classes/verifications/backup-code-verification.js';
import { TotpVerification } from '../experience/classes/verifications/totp-verification.js';
import { WebAuthnVerification } from '../experience/classes/verifications/web-authn-verification.js';
import type { UserRouter, RouterInitArgs } from '../types.js';

const verificationApiPrefix = '/verifications';

const getSecondFactorVerificationTtlMs = async (queries: Queries): Promise<number> => {
  const maxAuthAgeSeconds = await queries.accountCenters.getMaximumAuthenticationAgeInSeconds();
  return Math.min(expirationTime, maxAuthAgeSeconds * 1000);
};

export default function mfaVerificationRoutes<T extends UserRouter>(
  ...[router, tenantContext]: RouterInitArgs<T>
) {
  const { queries, libraries, sentinel } = tenantContext;

  router.post(
    `${verificationApiPrefix}/totp/verify`,
    koaGuard({
      body: z.object({
        code: z.string().min(1).max(32),
      }),
      response: z.object({
        verificationRecordId: z.string(),
        expiresAt: z.string(),
      }),
      status: [201, 400, 403, 429],
    }),
    async (ctx, next) => {
      const { id: userId, clientId } = ctx.auth;
      const { code } = ctx.guard.body;

      await assertFirstPartyClient(queries, clientId);

      const totpVerification = TotpVerification.create(libraries, queries, userId);

      await withSentinel(
        {
          ctx,
          sentinel,
          queries,
          action: SentinelActivityAction.MfaTotp,
          identifier: {
            type: AdditionalIdentifier.UserId,
            value: userId,
          },
          payload: {
            verificationId: totpVerification.id,
          },
        },
        totpVerification.verifyUserExistingTotp(code)
      );

      const ttlMs = await getSecondFactorVerificationTtlMs(queries);
      const { expiresAt } = await insertVerificationRecord(
        totpVerification,
        queries,
        userId,
        ttlMs
      );

      ctx.body = {
        verificationRecordId: totpVerification.id,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      ctx.status = 201;

      return next();
    }
  );

  router.post(
    `${verificationApiPrefix}/backup-code/verify`,
    koaGuard({
      body: z.object({
        code: z.string().min(1).max(64),
      }),
      response: z.object({
        verificationRecordId: z.string(),
        expiresAt: z.string(),
      }),
      status: [201, 400, 403, 429],
    }),
    async (ctx, next) => {
      const { id: userId, clientId } = ctx.auth;
      const { code } = ctx.guard.body;

      await assertFirstPartyClient(queries, clientId);

      const backupCodeVerification = BackupCodeVerification.create(libraries, queries, userId);

      await withSentinel(
        {
          ctx,
          sentinel,
          queries,
          action: SentinelActivityAction.MfaBackupCode,
          identifier: {
            type: AdditionalIdentifier.UserId,
            value: userId,
          },
          payload: {
            verificationId: backupCodeVerification.id,
          },
        },
        backupCodeVerification.verify(code)
      );

      backupCodeVerification.redactCodeForStorage();

      const ttlMs = await getSecondFactorVerificationTtlMs(queries);
      const { expiresAt } = await insertVerificationRecord(
        backupCodeVerification,
        queries,
        userId,
        ttlMs
      );

      ctx.body = {
        verificationRecordId: backupCodeVerification.id,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      ctx.status = 201;

      return next();
    }
  );

  router.post(
    `${verificationApiPrefix}/web-authn/authentication`,
    koaGuard({
      response: z.object({
        verificationRecordId: z.string(),
        authenticationOptions: webAuthnAuthenticationOptionsGuard,
        expiresAt: z.string(),
      }),
      status: [200, 400, 403],
    }),
    async (ctx, next) => {
      const { id: userId, clientId } = ctx.auth;

      await assertFirstPartyClient(queries, clientId);

      const webAuthnVerification = WebAuthnVerification.create(libraries, queries, userId);

      const authenticationOptions =
        await webAuthnVerification.generateWebAuthnAuthenticationOptions(ctx);

      const ttlMs = await getSecondFactorVerificationTtlMs(queries);
      const { expiresAt } = await insertVerificationRecord(
        webAuthnVerification,
        queries,
        userId,
        ttlMs
      );

      ctx.body = {
        verificationRecordId: webAuthnVerification.id,
        authenticationOptions,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      ctx.status = 200;

      return next();
    }
  );

  router.post(
    `${verificationApiPrefix}/web-authn/authentication/verify`,
    koaGuard({
      body: z.object({
        verificationRecordId: z.string(),
        payload: webAuthnVerificationPayloadGuard,
      }),
      response: z.object({
        verificationRecordId: z.string(),
        expiresAt: z.string(),
      }),
      status: [200, 400, 403, 404, 429],
    }),
    async (ctx, next) => {
      const { id: userId, clientId } = ctx.auth;
      const { verificationRecordId, payload } = ctx.guard.body;

      await assertFirstPartyClient(queries, clientId);

      const webAuthnVerification = await buildVerificationRecordByIdAndType({
        type: VerificationType.WebAuthn,
        id: verificationRecordId,
        queries,
        libraries,
        userId,
      });

      assertThat(
        !webAuthnVerification.isNewBindMfaVerification &&
          Boolean(webAuthnVerification.authenticationChallenge),
        'session.mfa.pending_info_not_found'
      );
      assertThat(!webAuthnVerification.isVerified, 'session.mfa.pending_info_not_found');

      await withSentinel(
        {
          ctx,
          sentinel,
          queries,
          action: SentinelActivityAction.WebAuthn,
          identifier: {
            type: AdditionalIdentifier.UserId,
            value: userId,
          },
          payload: {
            verificationId: webAuthnVerification.id,
          },
        },
        webAuthnVerification.verifyWebAuthnAuthentication(ctx, payload)
      );

      const updatedRecord = await updateVerificationRecord(webAuthnVerification, queries);

      ctx.body = {
        verificationRecordId: webAuthnVerification.id,
        expiresAt: new Date(updatedRecord.expiresAt).toISOString(),
      };
      ctx.status = 200;

      return next();
    }
  );

  router.delete(
    `${verificationApiPrefix}/:verificationRecordId`,
    koaGuard({
      params: z.object({
        verificationRecordId: z.string().min(1),
      }),
      status: [204, 403, 404],
    }),
    async (ctx, next) => {
      const { id: userId, clientId } = ctx.auth;
      const { verificationRecordId } = ctx.guard.params;

      await assertFirstPartyClient(queries, clientId);

      await queries.verificationRecords.deleteByIdAndUserId(verificationRecordId, userId);

      ctx.status = 204;

      return next();
    }
  );
}
