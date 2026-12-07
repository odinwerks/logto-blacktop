import { describe, expect, it } from 'vitest';

import { SignInIdentifier } from '../foundations/index.js';

import {
  identifierPayloadGuard,
  interactionIdentifierGuard,
  profileGuard,
  socialEmailPayloadGuard,
  socialPhonePayloadGuard,
  updateProfileApiPayloadGuard,
} from './interactions.js';
import {
  emailIdentifierGuard,
  emailIdentifierMaxLength,
  phoneIdentifierGuard,
  phoneIdentifierMaxLength,
  usernameIdentifierGuard,
  usernameIdentifierMaxLength,
} from './verification-code.js';

const emailOfLength = (length: number) => 'a'.repeat(length - '@logto.io'.length) + '@logto.io';

// The shape that blocked the event loop with the former quadratic `emailRegEx`; it is now rejected
// by the length cap before the pattern is evaluated.
const oversizedEmail = 'a@' + 'x'.repeat(1_000_000);

describe('identifier length caps in interaction guards', () => {
  it('exposes the caps that match the database columns', () => {
    expect(emailIdentifierMaxLength).toBe(128);
    expect(phoneIdentifierMaxLength).toBe(32);
    expect(usernameIdentifierMaxLength).toBe(128);
  });

  it('caps email identifiers at the database column width', () => {
    expect(emailIdentifierGuard.safeParse(emailOfLength(emailIdentifierMaxLength)).success).toBe(
      true
    );
    expect(
      emailIdentifierGuard.safeParse(emailOfLength(emailIdentifierMaxLength + 1)).success
    ).toBe(false);
    expect(emailIdentifierGuard.safeParse(oversizedEmail).success).toBe(false);
  });

  it('caps phone identifiers at the database column width', () => {
    expect(phoneIdentifierGuard.safeParse('1'.repeat(phoneIdentifierMaxLength)).success).toBe(true);
    expect(phoneIdentifierGuard.safeParse('1'.repeat(phoneIdentifierMaxLength + 1)).success).toBe(
      false
    );
  });

  it('caps username identifiers at the database column width', () => {
    expect(usernameIdentifierGuard.safeParse('a'.repeat(usernameIdentifierMaxLength)).success).toBe(
      true
    );
    expect(
      usernameIdentifierGuard.safeParse('a'.repeat(usernameIdentifierMaxLength + 1)).success
    ).toBe(false);
  });

  it('caps the generic interaction identifier at the largest per-type cap', () => {
    expect(
      interactionIdentifierGuard.safeParse({
        type: SignInIdentifier.Email,
        value: emailOfLength(emailIdentifierMaxLength),
      }).success
    ).toBe(true);
    expect(
      interactionIdentifierGuard.safeParse({
        type: SignInIdentifier.Email,
        value: emailOfLength(emailIdentifierMaxLength + 1),
      }).success
    ).toBe(false);
  });

  it('rejects an oversized profile identifier quickly', () => {
    const start = performance.now();
    const result = profileGuard.safeParse({ email: oversizedEmail });
    const elapsed = performance.now() - start;

    expect(result.success).toBe(false);
    expect(elapsed).toBeLessThan(50);
  });

  it('rejects an oversized legacy interaction identifier without evaluating the pattern', () => {
    expect(
      identifierPayloadGuard.safeParse({ email: oversizedEmail, password: 'p' }).success
    ).toBe(false);
    expect(
      identifierPayloadGuard.safeParse({ phone: oversizedEmail, password: 'p' }).success
    ).toBe(false);
    expect(
      identifierPayloadGuard.safeParse({
        username: 'a'.repeat(usernameIdentifierMaxLength + 1),
        password: 'p',
      }).success
    ).toBe(false);
  });

  it('caps the social email and phone payloads', () => {
    expect(
      socialEmailPayloadGuard.safeParse({
        connectorId: 'connector',
        email: emailOfLength(emailIdentifierMaxLength),
      }).success
    ).toBe(true);
    expect(
      socialEmailPayloadGuard.safeParse({
        connectorId: 'connector',
        email: emailOfLength(emailIdentifierMaxLength + 1),
      }).success
    ).toBe(false);
    expect(
      socialPhonePayloadGuard.safeParse({
        connectorId: 'connector',
        phone: '1'.repeat(phoneIdentifierMaxLength),
      }).success
    ).toBe(true);
    expect(
      socialPhonePayloadGuard.safeParse({
        connectorId: 'connector',
        phone: '1'.repeat(phoneIdentifierMaxLength + 1),
      }).success
    ).toBe(false);
  });

  it('caps the profile update username', () => {
    expect(
      updateProfileApiPayloadGuard.safeParse({
        type: SignInIdentifier.Username,
        value: 'a'.repeat(usernameIdentifierMaxLength),
      }).success
    ).toBe(true);
    expect(
      updateProfileApiPayloadGuard.safeParse({
        type: SignInIdentifier.Username,
        value: 'a'.repeat(usernameIdentifierMaxLength + 1),
      }).success
    ).toBe(false);
  });
});
