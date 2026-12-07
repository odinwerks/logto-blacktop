import { TemplateType } from '@logto/connector-kit';
import { SentinelActivityAction } from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';

import { MockTenant } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;
const { mockEsmWithActual } = createMockUtils(jest);

// Stub the guard so the route test can assert the options it receives; `send` still runs.
const { withMessageRateGuard } = await mockEsmWithActual(
  '#src/sentinel/message-rate-guard.js',
  () => ({
    // The route builds a guard before calling the wrapper; the build is irrelevant when the
    // wrapper itself is stubbed.
    buildMessageRateGuard: jest.fn(async () => ({})),
    withMessageRateGuard: jest.fn(
      async (_guard: unknown, _options: unknown, send: () => Promise<unknown>) => send()
    ),
  })
);

const passcodeLibraries = await mockEsmWithActual('#src/libraries/passcode.js', () => ({
  createPasscode: jest.fn(),
  sendPasscode: jest.fn(),
  verifyPasscode: jest.fn(),
}));

const { createPasscode, sendPasscode, verifyPasscode } = passcodeLibraries;

const passcodeQueries = await mockEsmWithActual('#src/queries/passcode.js', () => ({
  findUnconsumedPasscodeByIdentifierAndType: jest.fn(async () => null),
  findUnconsumedPasscodesByIdentifierAndType: jest.fn(),
}));

const verificationCodeRoutes = await pickDefault(import('./verification-code.js'));

describe('Generic verification code flow triggered by management API', () => {
  const tenantContext = new MockTenant(undefined, { passcodes: passcodeQueries }, undefined, {
    passcodes: passcodeLibraries,
  });
  const verificationCodeRequest = createRequester({
    authedRoutes: verificationCodeRoutes,
    tenantContext,
  });
  const type = TemplateType.Generic;

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('POST /verification-codes with email should not throw', async () => {
    const email = 'test@abc.com';
    const response = await verificationCodeRequest.post('/verification-codes').send({ email });
    expect(response.status).toEqual(204);
    expect(createPasscode).toBeCalledWith(undefined, type, { email });
    expect(sendPasscode).toBeCalled();
  });

  test('POST /verification-codes passes the caller IP to the message rate guard', async () => {
    const email = 'test@abc.com';
    const response = await verificationCodeRequest.post('/verification-codes').send({ email });
    expect(response.status).toEqual(204);
    // The guard must receive a non-empty caller IP so the per-IP cap applies on this route too.
    expect(withMessageRateGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: SentinelActivityAction.VerificationCodeSend,
        recipient: email,
        ip: expect.stringMatching(/\S/),
      }),
      expect.any(Function)
    );
  });

  test('POST /verification-codes with phone number should not throw', async () => {
    const phone = '1234567890';
    const response = await verificationCodeRequest.post('/verification-codes').send({ phone });
    expect(response.status).toEqual(204);
    expect(createPasscode).toBeCalledWith(undefined, type, { phone });
    expect(sendPasscode).toBeCalled();
  });

  test('POST /verification-codes rejects an over-long email with 400 before sending', async () => {
    const email = 'a' + '@b(c)'.repeat(130_000) + '.io';
    const response = await verificationCodeRequest.post('/verification-codes').send({ email });
    expect(response.status).toEqual(400);
    expect(createPasscode).not.toBeCalled();
    expect(sendPasscode).not.toBeCalled();
  });

  test('POST /verification-codes rejects an over-long phone with 400 before sending', async () => {
    const response = await verificationCodeRequest
      .post('/verification-codes')
      .send({ phone: '1'.repeat(33) });
    expect(response.status).toEqual(400);
    expect(createPasscode).not.toBeCalled();
    expect(sendPasscode).not.toBeCalled();
  });

  test('POST /verification-codes with invalid payload should throw', async () => {
    await expect(
      verificationCodeRequest.post('/verification-codes').send({
        foo: 'bar',
      })
    ).resolves.toHaveProperty('status', 400);
  });

  test('POST /verification-codes/verify with email and code should not throw', async () => {
    const email = 'test@abc.com';
    const verificationCode = '000000';
    const response = await verificationCodeRequest
      .post('/verification-codes/verify')
      .send({ email, verificationCode });
    expect(response.status).toEqual(204);
    expect(verifyPasscode).toBeCalledWith(undefined, type, verificationCode, { email });
  });

  test('POST /verification-codes/verify with phone number and code should not throw', async () => {
    const phone = '1234567890';
    const verificationCode = '123456';
    const response = await verificationCodeRequest
      .post('/verification-codes/verify')
      .send({ phone, verificationCode });
    expect(response.status).toEqual(204);
    expect(verifyPasscode).toBeCalledWith(undefined, type, verificationCode, { phone });
  });

  test('POST /verification-codes/verify with invalid payload should throw', async () => {
    await expect(
      verificationCodeRequest.post('/verification-codes/verify').send({
        foo: 'bar',
      })
    ).resolves.toHaveProperty('status', 400);
  });
});
