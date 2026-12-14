import { usernameRegEx } from '@logto/core-kit';
import {
  InteractionEvent,
  SentinelActivityAction,
  SignInIdentifier,
  VerificationType,
} from '@logto/schemas';
import { Action } from '@logto/schemas/lib/types/log/interaction.js';
import type Router from 'koa-router';
import { z } from 'zod';

import RequestError from '#src/errors/RequestError/index.js';
import koaGuard from '#src/middleware/koa-guard.js';
import { getTrustedClientIp } from '#src/sentinel/client-ip.js';
import type TenantContext from '#src/tenants/TenantContext.js';
import assertThat from '#src/utils/assert-that.js';

import { consumeRateBudget } from '../classes/libraries/sentinel-guard.js';
import { NewPasswordIdentityVerification } from '../classes/verifications/new-password-identity-verification.js';
import { experienceRoutes } from '../const.js';
import koaExperienceVerificationsAuditLog from '../middleware/koa-experience-verifications-audit-log.js';
import { type ExperienceInteractionRouterContext } from '../types.js';

export default function newPasswordIdentityVerificationRoutes<
  T extends ExperienceInteractionRouterContext,
>(router: Router<unknown, T>, { libraries, queries }: TenantContext) {
  router.post(
    `${experienceRoutes.verification}/new-password-identity`,
    koaGuard({
      body: z.object({
        identifier: z.object({
          // Only username is supported for now
          type: z.literal(SignInIdentifier.Username),
          value: z.string().regex(usernameRegEx),
        }),
        password: z.string(),
      }),
      status: [200, 400, 422, 429],
      response: z.object({
        verificationId: z.string(),
      }),
    }),
    koaExperienceVerificationsAuditLog({
      type: VerificationType.NewPasswordIdentity,
      action: Action.Submit,
    }),
    async (ctx, next) => {
      const { identifier, password } = ctx.guard.body;
      const { experienceInteraction, verificationAuditLog } = ctx;

      // The record only proposes a password for an account that does not exist yet. In any other
      // event it would sit next to the identified user's records without ever authenticating them.
      assertThat(
        experienceInteraction.interactionEvent === InteractionEvent.Register,
        new RequestError({ code: 'session.invalid_interaction_type', status: 400 })
      );

      verificationAuditLog.append({
        payload: {
          identifier,
          password,
        },
      });

      // Registration hashes an attacker-supplied password (`createPasswordDigest`) for an account
      // that does not exist yet, so there is no stored hash to slow the caller down and no
      // per-identifier lockout to trip. Gate the hashing itself, per caller and per tenant, before
      // it runs.
      const budgets = [
        { subject: `ip:${getTrustedClientIp(ctx.request)}`, max: 20 },
        // A tenant-wide backstop that survives an attacker rotating source addresses.
        { subject: 'global', max: 500 },
      ];

      for (const { subject, max } of budgets) {
        const overBudget = await consumeRateBudget({
          queries,
          scope: 'new-password-identity',
          subject,
          action: SentinelActivityAction.Password,
          windowSeconds: 3600,
          max,
          record: true,
        });

        assertThat(!overBudget, new RequestError({ code: 'request.rate_limited', status: 429 }));
      }

      const newPasswordIdentityVerification = NewPasswordIdentityVerification.create(
        libraries,
        queries,
        identifier
      );

      await newPasswordIdentityVerification.verify(password);

      experienceInteraction.setVerificationRecord(newPasswordIdentityVerification);

      await experienceInteraction.save();

      ctx.body = { verificationId: newPasswordIdentityVerification.id };

      ctx.status = 200;

      return next();
    }
  );
}
