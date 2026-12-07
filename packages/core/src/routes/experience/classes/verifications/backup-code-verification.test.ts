import { MfaFactor, VerificationType } from '@logto/schemas';

import RequestError from '#src/errors/RequestError/index.js';
import { MockTenant } from '#src/test-utils/tenant.js';
import { sensitiveDataMask } from '#src/utils/sensitive-data.js';

const { jest } = import.meta;

const { BackupCodeVerification } = await import('./backup-code-verification.js');

describe('BackupCodeVerification', () => {
  const userId = 'userId';
  const mfaVerificationId = 'backup-code-id';
  const findUserById = jest.fn();
  const consumeUserBackupCode = jest.fn();
  const tenant = new MockTenant(undefined, {
    users: { findUserById, consumeUserBackupCode },
  });

  const createVerification = () =>
    new BackupCodeVerification(tenant.libraries, tenant.queries, {
      id: 'verificationId',
      type: VerificationType.BackupCode,
      userId,
    });

  const mockUserWithBackupCodes = () => ({
    mfaVerifications: [
      {
        id: mfaVerificationId,
        type: MfaFactor.BackupCode,
        createdAt: '2024-01-01T00:00:00.000Z',
        codes: [
          { code: '0123456789' },
          { code: '9876543210', usedAt: '2024-01-02T00:00:00.000Z' },
        ],
      },
    ],
  });

  beforeEach(() => {
    jest.clearAllMocks();
    findUserById.mockResolvedValue(mockUserWithBackupCodes());
    consumeUserBackupCode.mockResolvedValue(mockUserWithBackupCodes());
  });

  it('consumes an unused backup code through the atomic query', async () => {
    const verification = createVerification();

    await verification.verify('0123456789');

    expect(verification.isVerified).toBe(true);
    expect(consumeUserBackupCode).toHaveBeenCalledWith(userId, mfaVerificationId, '0123456789');
  });

  it('rejects a code that is already used without writing', async () => {
    const verification = createVerification();

    await expect(verification.verify('9876543210')).rejects.toEqual(
      new RequestError('session.mfa.invalid_backup_code')
    );
    expect(verification.isVerified).toBe(false);
    expect(consumeUserBackupCode).not.toHaveBeenCalled();
  });

  it('rejects an unknown code without writing', async () => {
    const verification = createVerification();

    await expect(verification.verify('aaaaaaaaaa')).rejects.toEqual(
      new RequestError('session.mfa.invalid_backup_code')
    );
    expect(consumeUserBackupCode).not.toHaveBeenCalled();
  });

  it('rejects when the code is consumed concurrently before this request writes', async () => {
    consumeUserBackupCode.mockResolvedValueOnce(null);

    const verification = createVerification();

    await expect(verification.verify('0123456789')).rejects.toEqual(
      new RequestError('session.mfa.invalid_backup_code')
    );
    expect(verification.isVerified).toBe(false);
  });

  it('skips verification when the same code was already verified on this record', async () => {
    const verification = createVerification();

    await verification.verify('0123456789');
    await verification.verify('0123456789');

    expect(consumeUserBackupCode).toHaveBeenCalledTimes(1);
  });

  describe('redactCodeForStorage', () => {
    it('replaces a verified code with sensitiveDataMask while keeping isVerified true', async () => {
      const verification = createVerification();

      await verification.verify('0123456789');
      verification.redactCodeForStorage();

      expect(verification.isVerified).toBe(true);
      expect(verification.toJson()).toEqual({
        id: 'verificationId',
        type: VerificationType.BackupCode,
        userId,
        code: sensitiveDataMask,
        backupCodes: undefined,
      });
      expect(verification.toSanitizedJson()).toEqual({
        id: 'verificationId',
        type: VerificationType.BackupCode,
        userId,
        code: sensitiveDataMask,
      });
    });

    it('is a no-op when the verification record has not been verified', () => {
      const verification = createVerification();

      verification.redactCodeForStorage();

      expect(verification.isVerified).toBe(false);
      expect(verification.toJson().code).toBeUndefined();
    });
  });
});
