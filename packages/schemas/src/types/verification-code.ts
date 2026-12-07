import { emailRegEx, phoneRegEx, usernameRegEx } from '@logto/core-kit';
import { z } from 'zod';

/**
 * Max length accepted for a user-supplied email address. Matches the `varchar(128)` columns that
 * store it (`users.primary_email`, `passcodes.email`, `one_time_tokens.email`); an address between
 * 129 and 256 characters used to pass the old 256 cap and then fail the insert with a 500. The cap
 * is also defense-in-depth for downstream address parsing in email connectors.
 */
export const emailIdentifierMaxLength = 128;
/**
 * Max length accepted for a user-supplied phone number. E.164 allows at most 15 digits; matches the
 * `passcodes.phone` column (`varchar(32)`).
 */
export const phoneIdentifierMaxLength = 32;
/** Max length accepted for a username. Matches the `users.username` column (`varchar(128)`). */
export const usernameIdentifierMaxLength = 128;
/**
 * Cap for a generic sign-in identifier value whose type is not known at validation time (e.g. the
 * identifier of a password verification payload). The largest per-type cap.
 */
export const identifierValueMaxLength = Math.max(
  emailIdentifierMaxLength,
  phoneIdentifierMaxLength,
  usernameIdentifierMaxLength
);

export const emailIdentifierGuard = z.string().max(emailIdentifierMaxLength).regex(emailRegEx);
export const phoneIdentifierGuard = z.string().max(phoneIdentifierMaxLength).regex(phoneRegEx);
export const usernameIdentifierGuard = z
  .string()
  .max(usernameIdentifierMaxLength)
  .regex(usernameRegEx);
const codeGuard = z.string().min(1);

// Used when requesting Logto to send a verification code to email or phone
export const requestVerificationCodePayloadGuard = z.union([
  z.object({ email: emailIdentifierGuard }),
  z.object({ phone: phoneIdentifierGuard }),
]);

export type RequestVerificationCodePayload = z.infer<typeof requestVerificationCodePayloadGuard>;

export const emailVerificationCodePayloadGuard = z.object({
  email: emailIdentifierGuard,
  verificationCode: codeGuard,
});
export type EmailVerificationCodePayload = z.infer<typeof emailVerificationCodePayloadGuard>;

export const phoneVerificationCodePayloadGuard = z.object({
  phone: phoneIdentifierGuard,
  verificationCode: codeGuard,
});
export type PhoneVerificationCodePayload = z.infer<typeof phoneVerificationCodePayloadGuard>;

// Used when requesting Logto to verify the validity of a verification code
export const verifyVerificationCodePayloadGuard = z.union([
  emailVerificationCodePayloadGuard,
  phoneVerificationCodePayloadGuard,
]);

export type VerifyVerificationCodePayload =
  | EmailVerificationCodePayload
  | PhoneVerificationCodePayload;
