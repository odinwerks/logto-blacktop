import { TemplateType } from '@logto/connector-kit';
import { SentinelActivityAction } from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';

import { mockUser } from '#src/__mocks__/index.js';
import { MessageRateGuard } from '#src/sentinel/message-rate-guard.js';
import type Queries from '#src/tenants/Queries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const assertFirstPartyClient = jest.fn();
jest.unstable_mockModule('#src/utils/assert-first-party-client.js', () => ({
  assertFirstPartyClient,
}));

const mockPasscode = { id: 'passcode-id', code: '123456', email: 'test@abc.com' };

const passcodeLibraries = await mockEsmWithActual('#src/libraries/passcode.js', () => ({
  createPasscode: jest.fn().mockResolvedValue(mockPasscode),
  sendPasscode: jest.fn(),
  verifyPasscode: jest.fn(),
}));

const { createPasscode, sendPasscode, verifyPasscode } = passcodeLibraries;

const mockedQueries = {
  users: {
    findUserById: jest.fn(async () => mockUser),
  },
} satisfies Partial2<Queries>;

const mockedLibraries = {
  verificationStatuses: {
    createVerificationStatus: jest.fn(),
  },
};

const codeType = TemplateType.Generic;

const verificationCodeRoutes = await pickDefault(import('./verification-code.js'));

describe('me verification code routes', () => {
  const tenantContext = new MockTenant(undefined, mockedQueries, undefined, {
    passcodes: passcodeLibraries,
    ...mockedLibraries,
  });
  const meRequest = createRequester({
    authedRoutes: [
      (router) => {
        router.use(async (ctx, next) => {
          ctx.auth = {
            ...ctx.auth,
            id: mockUser.id,
            clientId: 'first-party-client',
          };

          return next();
        });
      },
      verificationCodeRoutes as never,
    ],
    tenantContext,
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('POST /verification-codes', () => {
    const email = 'test@abc.com';

    it('should create and send passcode with email', async () => {
      const response = await meRequest.post('/verification-codes').send({ email });
      expect(response.status).toEqual(204);
      expect(assertFirstPartyClient).toHaveBeenCalledWith(
        expect.any(Object),
        'first-party-client',
        { requireClientId: true }
      );
      expect(createPasscode).toHaveBeenCalledWith(undefined, codeType, { email });
      expect(sendPasscode).toHaveBeenCalled();
    });

    it('should use the trusted rightmost X-Forwarded-For hop for the connector and rate guard', async () => {
      const reserve = jest.spyOn(MessageRateGuard.prototype, 'reserve');
      const trustedProxyRequest = createRequester({
        authedRoutes: [
          (router) => {
            router.use(async (ctx, next) => {
              // Match production Koa proxy mode so request.ips parses the forwarded chain.
              ctx.request.app.proxy = true;

              return next();
            });
          },
          verificationCodeRoutes as never,
        ],
        tenantContext,
      });

      const response = await trustedProxyRequest
        .post('/verification-codes')
        .set('X-Forwarded-For', '198.51.100.1, 203.0.113.7')
        .send({ email });

      expect(response.status).toEqual(204);
      expect(sendPasscode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ip: '203.0.113.7' })
      );
      expect(reserve).toHaveBeenCalledWith(
        SentinelActivityAction.VerificationCodeSend,
        email,
        '203.0.113.7'
      );
    });

    it('should pass body locale to sendPasscode when provided', async () => {
      const response = await meRequest.post('/verification-codes').send({ email, locale: 'ka' });
      expect(response.status).toEqual(204);
      // Locale should be stripped from body before createPasscode
      expect(createPasscode).toHaveBeenCalledWith(undefined, codeType, { email });
      expect(sendPasscode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ locale: 'ka' })
      );
    });

    it('should reject an address list instead of counting it as one recipient', async () => {
      const response = await meRequest
        .post('/verification-codes')
        .send({ email: 'a@x.com,b@y.com' });
      expect(response.status).toEqual(400);
      expect(createPasscode).not.toHaveBeenCalled();
      expect(sendPasscode).not.toHaveBeenCalled();
    });

    it('should reject an email longer than the identifier cap', async () => {
      const response = await meRequest
        .post('/verification-codes')
        .send({ email: `${'a'.repeat(120)}@example.com` });
      expect(response.status).toEqual(400);
      expect(sendPasscode).not.toHaveBeenCalled();
    });

    it('should pass region-tagged locale through verbatim', async () => {
      const response = await meRequest.post('/verification-codes').send({ email, locale: 'ka-GE' });
      expect(response.status).toEqual(204);
      // Locale should be stripped from body before createPasscode
      expect(createPasscode).toHaveBeenCalledWith(undefined, codeType, { email });
      expect(sendPasscode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ locale: 'ka-GE' })
      );
    });
  });

  describe('POST /verification-codes/verify', () => {
    it('should verify passcode successfully', async () => {
      const verificationCode = '123456';
      const response = await meRequest
        .post('/verification-codes/verify')
        .send({ email: 'test@abc.com', verificationCode });
      expect(response.status).toEqual(204);
      expect(verifyPasscode).toHaveBeenCalled();
    });
  });
});
