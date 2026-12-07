import { createMockProvider } from '#src/test-utils/oidc-provider.js';
import { MockTenant } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

import { interactionPrefix } from './const.js';

const { jest } = import.meta;

/**
 * The interaction-details middleware resolves the provider interaction for every mounted route.
 * It is the marker that tells us whether a request reached the (only) mounted legacy router.
 */
const interactionDetails = jest.fn(async () => ({
  params: {},
  jti: 'jti',
  client_id: 'clientId',
}));

const tenantContext = new MockTenant(createMockProvider(interactionDetails), {
  signInExperiences: {
    findDefaultSignInExperience: jest.fn(),
  },
  users: {
    findUserById: jest.fn(),
  },
});

const { default: legacyConsentRoutes } = await import('./consent-only.js');

describe('legacy interaction routes (retired except consent)', () => {
  const request = createRequester({
    anonymousRoutes: legacyConsentRoutes,
    tenantContext,
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const send = (method: string, path: string) => {
    switch (method) {
      case 'GET': {
        return request.get(path);
      }
      case 'POST': {
        return request.post(path);
      }
      case 'PUT': {
        return request.put(path);
      }
      case 'PATCH': {
        return request.patch(path);
      }
      case 'DELETE': {
        return request.delete(path);
      }
      default: {
        throw new Error(`Unsupported method: ${method}`);
      }
    }
  };

  // 404 on every retired route is the observable proof that the legacy surface is unmounted.
  it.each([
    ['PUT', `${interactionPrefix}/mfa`],
    ['PUT', `${interactionPrefix}/mfa-skipped`],
    ['POST', `${interactionPrefix}/bind-mfa`],
    ['PUT', `${interactionPrefix}/event`],
    ['PUT', interactionPrefix],
    ['PATCH', interactionPrefix],
    ['DELETE', interactionPrefix],
    ['POST', `${interactionPrefix}/submit`],
    ['PUT', `${interactionPrefix}/identifiers`],
    ['PATCH', `${interactionPrefix}/identifiers`],
    ['PATCH', `${interactionPrefix}/profile`],
    ['POST', `${interactionPrefix}/verification/totp`],
    ['POST', `${interactionPrefix}/verification/verification-code`],
    ['GET', `${interactionPrefix}/single-sign-on/connectors`],
  ])('%s %s should return 404', async (method, path) => {
    const response = await send(method, path).send({});

    expect(response.status).toEqual(404);
    expect(interactionDetails).not.toHaveBeenCalled();
  });

  it.each(['GET', 'POST'])(
    '%s /interaction/consent should still reach the consent handler',
    async (method) => {
      const response = await send(method, `${interactionPrefix}/consent`).send({});

      // The handler rejects because there is no interaction session, but it is reached: the
      // interaction-details middleware ran and the response is the OIDC session error (400),
      // not 404.
      expect(interactionDetails).toHaveBeenCalled();
      expect(response.status).toEqual(400);
    }
  );
});
