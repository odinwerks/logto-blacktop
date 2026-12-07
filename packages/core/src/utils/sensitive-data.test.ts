import { LogResult } from '@logto/schemas';

import { sanitizeLogContextPayload, sanitizeSensitiveDataRecord } from './sensitive-data.js';

describe('sensitive data sanitization', () => {
  it('uses one canonical policy for omitted, masked, and explicitly safe fields', () => {
    const nul = String.fromCodePoint(0);

    expect(
      sanitizeSensitiveDataRecord({
        javaScript: 'private script',
        scriptResult: 'private script result',
        environmentVariablesBackup: { TOKEN: 'private environment value' },
        [`pass${nul}word`]: 'private password',
        hasPassword: true,
        passwordVerified: 'private password status',
        applicationSecret: { name: 'rotation-2' },
        unsafeApplicationSecret: { name: 'rotation-2', value: 'private application secret' },
        note: `safe${nul}value`,
      })
    ).toEqual({
      password: '******',
      hasPassword: true,
      passwordVerified: '******',
      applicationSecret: { name: 'rotation-2' },
      unsafeApplicationSecret: '******',
      note: 'safevalue',
    });
  });

  it('masks MFA backup and TOTP codes and keeps other codes readable', () => {
    expect(
      sanitizeSensitiveDataRecord({
        verification: { type: 'BackupCode', backupCodes: ['a1b2c3d4e5'] },
        bindMfa: { type: 'BackupCode', codes: ['a1b2c3d4e5'] },
        verificationRecord: {
          id: 'record-1',
          type: 'BackupCode',
          userId: 'user-1',
          code: 'a1b2c3d4e5',
        },
        totpVerificationRecord: { id: 'record-2', type: 'Totp', code: '123456' },
        customData: { codes: ['promo-1'] },
        error: { code: 'session.mfa.invalid_backup_code' },
      })
    ).toEqual({
      verification: { type: 'BackupCode', backupCodes: '******' },
      bindMfa: { type: 'BackupCode', codes: '******' },
      verificationRecord: {
        id: 'record-1',
        type: 'BackupCode',
        userId: 'user-1',
        code: '******',
      },
      totpVerificationRecord: { id: 'record-2', type: 'Totp', code: '******' },
      customData: { codes: ['promo-1'] },
      error: { code: 'session.mfa.invalid_backup_code' },
    });
  });

  it('masks codes appended to BackupCode and Totp log entries while keeping non-MFA codes', () => {
    expect(
      sanitizeLogContextPayload({
        key: 'Interaction.SignIn.Verification.BackupCode.Submit',
        result: LogResult.Success,
        payload: { code: 'a1b2c3d4e5' },
        error: { code: 'session.mfa.invalid_backup_code' },
      })
    ).toEqual({
      key: 'Interaction.SignIn.Verification.BackupCode.Submit',
      result: LogResult.Success,
      payload: { code: '******' },
      error: { code: 'session.mfa.invalid_backup_code' },
    });

    expect(
      sanitizeLogContextPayload({
        key: 'Interaction.SignIn.Verification.Totp.Submit',
        result: LogResult.Success,
        payload: { code: '123456' },
        error: { code: 'session.mfa.invalid_totp_code' },
      })
    ).toEqual({
      key: 'Interaction.SignIn.Verification.Totp.Submit',
      result: LogResult.Success,
      payload: { code: '******' },
      error: { code: 'session.mfa.invalid_totp_code' },
    });

    expect(
      sanitizeLogContextPayload({
        key: 'Interaction.SignIn.Submit',
        result: LogResult.Success,
        payload: { code: 'promo-1' },
      })
    ).toEqual({
      key: 'Interaction.SignIn.Submit',
      result: LogResult.Success,
      payload: { code: 'promo-1' },
    });
  });
});
