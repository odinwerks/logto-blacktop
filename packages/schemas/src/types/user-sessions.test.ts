import { describe, expect, it } from 'vitest';

import { respondentSessionVerificationResponseGuard } from './user-sessions.js';

const successResponse = {
  contractVersion: 1,
  valid: true,
  evaluatedAt: '2026-08-29T12:00:00.000Z',
  sessionExpiresAt: '2026-08-29T13:00:00.000Z',
  lastActiveAt: '2026-08-29T11:58:30.000Z',
  inactivitySeconds: 90,
  maxInactivitySeconds: 90,
} as const;

describe('respondentSessionVerificationResponseGuard assurance fields', () => {
  it('preserves the legacy success shape without assurance fields', () => {
    expect(respondentSessionVerificationResponseGuard.parse(successResponse)).toEqual(
      successResponse
    );
  });

  it.each([
    { amr: ['pwd'], authTime: 1_788_799_600 },
    { amr: ['pwd', 'otp', 'mfa'], authTime: 1_788_799_600 },
  ])('accepts paired assurance fields: %j', (assurance) => {
    const response = { ...successResponse, ...assurance };

    expect(respondentSessionVerificationResponseGuard.parse(response)).toEqual(response);
  });

  it.each([
    { amr: ['pwd'] },
    { authTime: 1_788_799_600 },
  ])('rejects a partial assurance pair: %j', (assurance) => {
    expect(
      respondentSessionVerificationResponseGuard.safeParse({ ...successResponse, ...assurance })
        .success
    ).toBe(false);
  });

  it.each([
    { amr: [''], authTime: 1_788_799_600 },
    { amr: Array.from({ length: 17 }, () => 'pwd'), authTime: 1_788_799_600 },
    { amr: ['pwd'], authTime: -1 },
    { amr: ['pwd'], authTime: 1.5 },
    { amr: ['pwd'], authTime: 10_000_000_000 },
  ])('rejects malformed assurance fields: %j', (assurance) => {
    expect(
      respondentSessionVerificationResponseGuard.safeParse({ ...successResponse, ...assurance })
        .success
    ).toBe(false);
  });
});
