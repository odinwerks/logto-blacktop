import { MfaFactor, type LogContextPayload } from '@logto/schemas';

import { isArray, isRecord } from '#src/utils/type.js';

export const sensitiveDataMask = '******';

const nullCharacter = String.fromCodePoint(0);
const safeSensitiveDataKeys = new Set(['passwordverified', 'haspassword']);
const exactSensitiveDataKeys = new Set(['authorization', 'xfunctionskey', 'token', 'backupcodes']);
const backupCodeVerificationSubmitLogKey = /^Interaction\.[^.]+\.Verification\.BackupCode\.Submit$/;
const sensitiveDataKeyFragments = [
  'secret',
  'password',
  'apikey',
  'privatekey',
  'credential',
  'cookie',
];

/** PostgreSQL rejects U+0000 anywhere in `jsonb`, including object keys. */
const stripNullCharactersFromString = (value: string): string =>
  value.includes(nullCharacter) ? value.replaceAll(nullCharacter, '') : value;

const normalizeSensitiveDataKey = (key: string) =>
  stripNullCharactersFromString(key).replaceAll(/[_-]/g, '').toLowerCase();

const shouldOmitSensitiveDataKey = (key: string) => {
  const normalizedKey = normalizeSensitiveDataKey(key);

  return (
    normalizedKey.startsWith('script') ||
    normalizedKey.endsWith('script') ||
    normalizedKey.includes('environmentvariables')
  );
};

const isSensitiveDataKey = (key: string, value: unknown) => {
  const normalizedKey = normalizeSensitiveDataKey(key);
  const isSafePasswordStatus =
    safeSensitiveDataKeys.has(normalizedKey) && typeof value === 'boolean';
  const isSafeApplicationSecretMetadata =
    normalizedKey === 'applicationsecret' &&
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.name === 'string';

  return (
    !isSafePasswordStatus &&
    !isSafeApplicationSecretMetadata &&
    (exactSensitiveDataKeys.has(normalizedKey) ||
      normalizedKey.endsWith('token') ||
      sensitiveDataKeyFragments.some((fragment) => normalizedKey.includes(fragment)))
  );
};

/**
 * Logto stores MFA verification codes next to `type: 'BackupCode'` or `type: 'Totp'`: generated
 * backup code lists under `codes`, and the code being verified under `code`. Other `code` and
 * `codes` keys, such as ones in custom data, identity provider profiles, or error payloads, stay
 * readable.
 */
const mfaCodeDataKeys = new Set(['code', 'codes']);
const mfaCodeFactorTypes = new Set<unknown>([MfaFactor.BackupCode, MfaFactor.TOTP]);

const isMfaCodeData = (key: string, record: Record<string, unknown>) =>
  mfaCodeDataKeys.has(normalizeSensitiveDataKey(key)) && mfaCodeFactorTypes.has(record.type);

export const sanitizeSensitiveDataRecord = (
  value: Record<string, unknown>
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).flatMap(([key, element]) => {
      const sanitizedKey = stripNullCharactersFromString(key);

      if (shouldOmitSensitiveDataKey(sanitizedKey)) {
        return [];
      }

      return [
        [
          sanitizedKey,
          isSensitiveDataKey(sanitizedKey, element) || isMfaCodeData(sanitizedKey, value)
            ? sensitiveDataMask
            : sanitizeSensitiveData(element),
        ],
      ];
    })
  );

const sanitizeSensitiveData = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return stripNullCharactersFromString(value);
  }

  if (isArray(value)) {
    return value.map((element) => sanitizeSensitiveData(element));
  }

  if (isRecord(value)) {
    return sanitizeSensitiveDataRecord(value);
  }

  return value;
};

const maskLogKeySensitiveFields = (
  logKey: string,
  payload: Record<string, unknown>
): Record<string, unknown> => {
  // The SAML POST binding logs the encoded signed assertion directly as `context`.
  if (logKey === 'SamlApplication.Callback' && typeof payload.context === 'string') {
    return { ...payload, context: sensitiveDataMask };
  }

  // Backup codes do not expire and stay unused if the attempt is blocked or rejected early.
  if (
    backupCodeVerificationSubmitLogKey.test(logKey) &&
    isRecord(payload.payload) &&
    payload.payload.code !== undefined
  ) {
    return { ...payload, payload: { ...payload.payload, code: sensitiveDataMask } };
  }

  // The IdP-initiated SSO session cookie ID is still unconsumed when this callback log is written.
  if (
    logKey === 'Interaction.SignIn.Verification.IdpInitiatedSso.Create' &&
    payload.ssoSessionId !== undefined
  ) {
    return { ...payload, ssoSessionId: sensitiveDataMask };
  }

  return payload;
};

/**
 * MFA code log entries name the factor in the key, e.g.
 * `Interaction.SignIn.Verification.BackupCode.Submit` or
 * `Interaction.SignIn.Verification.Totp.Submit`. A `code` appended to their `payload` is the
 * submitted MFA code, which the record-shape rule above cannot detect, so mask it by key.
 */
const isMfaCodeLogKey = (key: string) =>
  key.includes('.BackupCode.') || key.includes('.Totp.');

/**
 * Reapply reserved fields after canonicalizing catch-all keys, so inputs such as `\0key` cannot
 * collide with the fields that define the log entry.
 */
export const sanitizeLogContextPayload = ({
  key,
  result,
  ...payload
}: LogContextPayload): LogContextPayload => {
  const logKey = stripNullCharactersFromString(key);
  const masked = maskLogKeySensitiveFields(logKey, sanitizeSensitiveDataRecord(payload));
  const { payload: appendedPayload } = masked;

  // Fork hardening: mask any MFA code (TOTP or backup code) appended to the payload, not only the
  // backup code submissions covered by `maskLogKeySensitiveFields`.
  if (isMfaCodeLogKey(logKey) && isRecord(appendedPayload) && 'code' in appendedPayload) {
    return {
      ...masked,
      payload: { ...appendedPayload, code: sensitiveDataMask },
      key: logKey,
      result,
    };
  }

  return {
    ...masked,
    key: logKey,
    result,
  };
};
