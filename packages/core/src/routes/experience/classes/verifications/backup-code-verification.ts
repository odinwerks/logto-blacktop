import {
  MfaFactor,
  VerificationType,
  type BindBackupCode,
  type MfaVerificationBackupCode,
  type BackupCodeVerificationRecordData,
  type SanitizedBackupCodeVerificationRecordData,
} from '@logto/schemas';
import { generateStandardId } from '@logto/shared';

import { generateBackupCodes } from '#src/libraries/verification-helpers/backup-code-validation.js';
import type Libraries from '#src/tenants/Libraries.js';
import type Queries from '#src/tenants/Queries.js';
import assertThat from '#src/utils/assert-that.js';
import { sensitiveDataMask } from '#src/utils/sensitive-data.js';

import { type MfaVerificationRecord } from './verification-record.js';

export {
  type BackupCodeVerificationRecordData,
  type SanitizedBackupCodeVerificationRecordData,
  backupCodeVerificationRecordDataGuard,
  sanitizedBackupCodeVerificationRecordDataGuard,
} from '@logto/schemas';

export class BackupCodeVerification implements MfaVerificationRecord<VerificationType.BackupCode> {
  /**
   * Factory method to create a new BackupCodeVerification instance
   *
   * @param userId The user id is required for backup code verification.
   * A BackupCodeVerification instance can only be created if the interaction is identified.
   */
  static create(libraries: Libraries, queries: Queries, userId: string) {
    return new BackupCodeVerification(libraries, queries, {
      id: generateStandardId(),
      type: VerificationType.BackupCode,
      userId,
    });
  }

  public readonly id: string;
  public readonly type = VerificationType.BackupCode;
  public readonly userId: string;
  private code?: string;
  private backupCodes?: string[];

  constructor(
    private readonly libraries: Libraries,
    private readonly queries: Queries,
    data: BackupCodeVerificationRecordData
  ) {
    const { id, userId, code, backupCodes } = data;

    this.id = id;
    this.userId = userId;
    this.code = code;
    this.backupCodes = backupCodes;
  }

  get isVerified() {
    return Boolean(this.code);
  }

  get isNewBindMfaVerification() {
    return false;
  }

  generate() {
    const codes = generateBackupCodes();
    this.backupCodes = codes;
    return codes;
  }

  async verify(code: string) {
    const {
      users: { findUserById, consumeUserBackupCode },
    } = this.queries;

    // Directly return if the code has been verified
    if (code === this.code) {
      return;
    }

    // Find the backupCodes record for the user
    const { mfaVerifications } = await findUserById(this.userId);
    const backupCodes = mfaVerifications.find(
      (mfa): mfa is MfaVerificationBackupCode => mfa.type === MfaFactor.BackupCode
    );

    assertThat(backupCodes, 'session.mfa.invalid_backup_code');

    assertThat(
      backupCodes.codes.some((backupCode) => backupCode.code === code && !backupCode.usedAt),
      'session.mfa.invalid_backup_code'
    );

    // Mark the backup code as used with used time. The update is conditional on the code still
    // being unused in the database, so a concurrent request that consumed it first makes this
    // one fail instead of both being accepted.
    const updatedUser = await consumeUserBackupCode(this.userId, backupCodes.id, code);

    assertThat(updatedUser, 'session.mfa.invalid_backup_code');

    this.code = code;
  }

  /**
   * Redacts the consumed backup code before persisting `verification_records.data` so the raw code
   * is never stored in the database, while keeping `isVerified === true`.
   */
  redactCodeForStorage() {
    if (this.code) {
      this.code = sensitiveDataMask;
    }
  }

  toBindMfa(): BindBackupCode {
    assertThat(this.backupCodes, 'session.mfa.pending_info_not_found');

    return {
      type: MfaFactor.BackupCode,
      codes: this.backupCodes,
    };
  }

  toJson(): BackupCodeVerificationRecordData {
    const { id, type, userId, code, backupCodes } = this;

    return {
      id,
      type,
      userId,
      code,
      backupCodes,
    };
  }

  toSanitizedJson(): SanitizedBackupCodeVerificationRecordData {
    const { id, type, userId, code } = this;

    return { id, type, userId, code };
  }
}
