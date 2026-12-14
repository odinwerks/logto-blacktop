import { MfaFactor, VerificationType } from '@logto/schemas';
import { createMockUtils } from '@logto/shared/esm';

import { mockUser, mockUserWebAuthnMfaVerification } from '#src/__mocks__/user.js';
import { mockWebAuthnVerificationPayload } from '#src/__mocks__/webauthn.js';
import RequestError from '#src/errors/RequestError/index.js';
import type { WithLogContext } from '#src/middleware/koa-audit-log.js';
import { createMockLogContext } from '#src/test-utils/koa-audit-log.js';
import { MockTenant } from '#src/test-utils/tenant.js';
import { createContextWithRouteParameters } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

const verifyAuthenticationResponse = jest
  .fn()
  .mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 2 } });

// Mock the underlying @simplewebauthn/server to return successful verification
await mockEsmWithActual('@simplewebauthn/server', () => ({
  generateRegistrationOptions: jest.fn().mockResolvedValue({ challenge: 'challenge' }),
  verifyRegistrationResponse: jest.fn().mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: {
        id: 'credentialId',
        publicKey: new Uint8Array([0xfb, 0xff]),
        counter: 0,
      },
    },
  }),
  generateAuthenticationOptions: jest
    .fn()
    .mockResolvedValue({ challenge: 'auth-challenge', allowCredentials: [] }),
  verifyAuthenticationResponse,
}));

const { WebAuthnVerification, SignInPasskeyVerification } = await import(
  './web-authn-verification.js'
);

describe('WebAuthnVerification', () => {
  const userId = mockUser.id;
  const rpId = 'example.com';

  const findUserById = jest.fn().mockResolvedValue(mockUser);
  const updateUserWebAuthnMfaVerification = jest.fn().mockResolvedValue(mockUser);
  const findDefaultAccountCenter = jest
    .fn()
    .mockResolvedValue({ webauthnRelatedOrigins: [] as string[] });

  const tenant = new MockTenant(undefined, {
    users: { findUserById, updateUserWebAuthnMfaVerification },
    accountCenters: { findDefaultAccountCenter },
  });

  const baseCtx: WithLogContext = {
    ...createContextWithRouteParameters({
      url: '/path',
      encrypted: true,
      host: rpId,
    }),
    // The mock context does not derive a usable ctx.URL from host + url; pin it like the
    // sibling tests do so the expected RP ID is the plain hostname.
    URL: new URL(`https://${rpId}/path`),
    ...createMockLogContext(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('verifyWebAuthnRegistration', () => {
    it('should throw when registrationRpId is missing', async () => {
      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        registrationChallenge: 'challenge-only',
      });

      await expect(
        verification.verifyWebAuthnRegistration(baseCtx, {
          id: 'id',
          rawId: 'id',
          response: { clientDataJSON: 'a', attestationObject: 'b' },
          clientExtensionResults: {},
        })
      ).rejects.toEqual(new RequestError('session.mfa.pending_info_not_found'));
    });

    it('should verify and produce BindWebAuthn with rpId', async () => {
      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        registrationChallenge: 'challenge',
        registrationRpId: rpId,
      });

      const ctx: WithLogContext = {
        ...createContextWithRouteParameters({
          url: 'https://example.com/any',
          encrypted: true,
          host: rpId,
          headers: { 'user-agent': 'agent-x' },
        }),
        ...createMockLogContext(),
      } as unknown as WithLogContext;

      await verification.verifyWebAuthnRegistration(ctx, {
        id: 'id',
        rawId: 'id',
        response: {
          clientDataJSON: 'a',
          attestationObject: 'b',
          transports: ['internal', 'hybrid'],
        },
        clientExtensionResults: {},
      });

      expect(verification.isVerified).toBe(true);
      expect(verification.toBindMfa()).toMatchObject({
        type: MfaFactor.WebAuthn,
        rpId,
        credentialId: 'credentialId',
        publicKey: '-_8',
        counter: 0,
        agent: 'agent-x',
        transports: ['internal', 'hybrid'],
      });
    });
  });

  describe('verifyWebAuthnAuthentication', () => {
    it('should backfill rpId', async () => {
      // User with an existing WebAuthn MFA missing rpId
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });

      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        authenticationChallenge: 'auth-challenge',
      });

      await verification.verifyWebAuthnAuthentication(baseCtx, {
        ...mockWebAuthnVerificationPayload,
        id: mockUserWebAuthnMfaVerification.credentialId,
      });

      // The query performs the rpId backfill and counter advance atomically.
      expect(updateUserWebAuthnMfaVerification).toHaveBeenCalledWith(
        userId,
        mockUserWebAuthnMfaVerification.id,
        rpId,
        2
      );
      expect(verification.isVerified).toBe(true);
    });

    it('should refresh metadata for a counterless authenticator without advancing its counter', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });
      verifyAuthenticationResponse.mockResolvedValueOnce({
        verified: true,
        authenticationInfo: { newCounter: 0 },
      });

      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        authenticationChallenge: 'auth-challenge',
      });

      await verification.verifyWebAuthnAuthentication(baseCtx, {
        ...mockWebAuthnVerificationPayload,
        id: mockUserWebAuthnMfaVerification.credentialId,
      });

      expect(updateUserWebAuthnMfaVerification).toHaveBeenCalledWith(
        userId,
        mockUserWebAuthnMfaVerification.id,
        rpId,
        0
      );
      expect(verification.isVerified).toBe(true);
    });

    it('should forward webauthnRelatedOrigins from AccountCenter to verifyAuthenticationResponse', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });
      findDefaultAccountCenter.mockResolvedValueOnce({
        webauthnRelatedOrigins: ['https://app.example.com', 'https://dashboard.example.com'],
      });

      const ctx: WithLogContext = {
        ...createContextWithRouteParameters({
          url: '/path',
          encrypted: true,
          host: rpId,
        }),
        ...createMockLogContext(),
        URL: new URL(`https://${rpId}/path`),
      } as unknown as WithLogContext;

      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        authenticationChallenge: 'auth-challenge',
      });

      await verification.verifyWebAuthnAuthentication(ctx, {
        ...mockWebAuthnVerificationPayload,
        id: mockUserWebAuthnMfaVerification.credentialId,
      });

      expect(verifyAuthenticationResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedOrigin: [
            'https://example.com',
            'https://app.example.com',
            'https://dashboard.example.com',
          ],
          expectedRPID: rpId,
          expectedChallenge: 'auth-challenge',
        })
      );
    });

    it('should fall back to request origin when default AccountCenter does not exist', async () => {
      findUserById.mockResolvedValueOnce({
        ...mockUser,
        mfaVerifications: [mockUserWebAuthnMfaVerification],
      });
      findDefaultAccountCenter.mockRejectedValueOnce(
        new RequestError({ code: 'entity.not_exists_with_id', status: 404 })
      );

      const ctx: WithLogContext = {
        ...createContextWithRouteParameters({
          url: '/path',
          encrypted: true,
          host: rpId,
        }),
        ...createMockLogContext(),
        URL: new URL(`https://${rpId}/path`),
      } as unknown as WithLogContext;

      const verification = new WebAuthnVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        userId,
        type: VerificationType.WebAuthn,
        verified: false,
        authenticationChallenge: 'auth-challenge',
      });

      await verification.verifyWebAuthnAuthentication(ctx, {
        ...mockWebAuthnVerificationPayload,
        id: mockUserWebAuthnMfaVerification.credentialId,
      });

      expect(verifyAuthenticationResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedOrigin: ['https://example.com'],
        })
      );
    });
  });
});

describe('SignInPasskeyVerification', () => {
  const rpId = 'example.com';

  const findUserById = jest.fn().mockResolvedValue(mockUser);
  const updateUserWebAuthnMfaVerification = jest.fn().mockResolvedValue(mockUser);
  const findUserByWebAuthnCredential = jest.fn().mockResolvedValue({
    ...mockUser,
    mfaVerifications: [mockUserWebAuthnMfaVerification],
  });
  const findDefaultAccountCenter = jest
    .fn()
    .mockResolvedValue({ webauthnRelatedOrigins: [] as string[] });

  const tenant = new MockTenant(undefined, {
    users: { findUserById, updateUserWebAuthnMfaVerification, findUserByWebAuthnCredential },
    accountCenters: { findDefaultAccountCenter },
  });

  const baseCtx: WithLogContext = {
    ...createContextWithRouteParameters({
      url: '/path',
      encrypted: true,
      host: rpId,
    }),
    ...createMockLogContext(),
    URL: new URL(`https://${rpId}/path`),
  } as unknown as WithLogContext;

  beforeEach(() => {
    jest.clearAllMocks();
    findUserByWebAuthnCredential.mockResolvedValue({
      ...mockUser,
      mfaVerifications: [mockUserWebAuthnMfaVerification],
    });
  });

  describe('verifyWebAuthnAuthentication', () => {
    it('should succeed for passkey sign-in verification', async () => {
      const verification = new SignInPasskeyVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        type: VerificationType.SignInPasskey,
        verified: false,
        authenticationChallenge: 'auth-challenge',
        authenticationRpId: rpId,
      });

      await verification.verifyWebAuthnAuthentication(baseCtx, {
        ...mockWebAuthnVerificationPayload,
        id: mockUserWebAuthnMfaVerification.credentialId,
      });

      expect(verification.isVerified).toBe(true);
      expect(verification.userId).toBe(mockUser.id);
      expect(updateUserWebAuthnMfaVerification).toHaveBeenCalledWith(
        mockUser.id,
        mockUserWebAuthnMfaVerification.id,
        rpId,
        2
      );
    });

    it('should throw 409 identity conflict when user id does not match verification record', async () => {
      const verification = new SignInPasskeyVerification(tenant.libraries, tenant.queries, {
        id: 'v-id',
        type: VerificationType.SignInPasskey,
        userId: 'different-user-id',
        verified: false,
        authenticationChallenge: 'auth-challenge',
        authenticationRpId: rpId,
      });

      await expect(
        verification.verifyWebAuthnAuthentication(baseCtx, {
          ...mockWebAuthnVerificationPayload,
          id: mockUserWebAuthnMfaVerification.credentialId,
        })
      ).rejects.toMatchError(new RequestError({ code: 'session.identity_conflict', status: 409 }));
    });
  });
});
