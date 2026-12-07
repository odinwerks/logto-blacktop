import {
  SentinelActionResult,
  SentinelActivityAction,
  SentinelActivityTargetType,
  SentinelDecision,
  defaultMessageRateLimitPolicy,
  type MessageRateLimitPolicy,
} from '@logto/schemas';
import { createMockQueryResult, type CommonQueryMethods } from '@silverhand/slonik';
import { sha256 } from 'hash-wasm';

import {
  assertSingleRecipient,
  canonicalizeRecipient,
  messageSendGlobalLimit,
  messageSendIpLimit,
  withMessageRateGuard,
} from './message-rate-guard.js';

const { jest } = import.meta;

const { MessageRateGuard, buildMessageRateGuard } = await import('./message-rate-guard.js');

const policy: MessageRateLimitPolicy = { sendWindow: 60, maxSendsPerRecipient: 3 };
const action = SentinelActivityAction.VerificationCodeSend;
const recipient = 'recipient@example.com';
const ip = '203.0.113.7';

const countActivities = jest.fn();
const insertActivity = jest.fn();
const getMessageRateLimitOverride = jest.fn();

const buildGuard = () => new MessageRateGuard({ countActivities, insertActivity }, policy);

const buildFactoryQueries = () => ({
  sentinelActivities: { countActivities, insertActivity },
  logtoConfigs: { getMessageRateLimitOverride },
});

/** A pool whose transaction hands the callback a connection recording every statement it runs. */
const buildPool = (counts: number[] = []) => {
  const queries: { sql: string }[] = [];
  const connection = {
    query: jest.fn(async (query: { sql: string }) => {
      queries.push({ sql: String(query.sql) });

      return createMockQueryResult([]);
    }),
    oneFirst: jest.fn(async () => counts.shift() ?? 0),
    any: jest.fn(async () => []),
  };
  const pool = {
    transaction: jest.fn(async (callback: (connection: unknown) => Promise<unknown>) =>
      callback(connection)
    ),
    query: jest.fn(async (query: unknown) => {
      queries.push({ sql: String((query as { sql: string }).sql) });

      return createMockQueryResult([]);
    }),
  };

  // Deliberately a partial mock: reserve() only uses `transaction`, and the transaction handle only
  // the count/insert paths of `createSentinelActivitiesQueries`.
  return { pool: pool as unknown as CommonQueryMethods, connection, queries };
};

beforeEach(() => {
  countActivities.mockReset();
  insertActivity.mockReset();
  getMessageRateLimitOverride.mockReset();
});

describe('canonicalizeRecipient', () => {
  it('folds email case and surrounding whitespace', () => {
    expect(canonicalizeRecipient('  Victim@Example.com ')).toBe('victim@example.com');
  });

  it('drops a +tag suffix so tagged variants share one bucket', () => {
    expect(canonicalizeRecipient('victim+signup@example.com')).toBe('victim@example.com');
    expect(canonicalizeRecipient('victim+a+b@example.com')).toBe('victim@example.com');
  });

  it('folds dots in Gmail addresses and googlemail.com', () => {
    expect(canonicalizeRecipient('v.ic.tim@gmail.com')).toBe('victim@gmail.com');
    expect(canonicalizeRecipient('v.i.c.t.i.m@GoogleMail.com')).toBe('victim@gmail.com');
  });

  it('keeps dots for domains that do not fold them', () => {
    // `v.ictim@example.com` is a different mailbox from `victim@example.com`.
    expect(canonicalizeRecipient('v.ictim@example.com')).toBe('v.ictim@example.com');
  });

  it('reduces phone numbers to their international digits', () => {
    expect(canonicalizeRecipient('+1 (650) 253-0000')).toBe('16502530000');
    expect(canonicalizeRecipient('16502530000')).toBe('16502530000');
  });
});

describe('assertSingleRecipient', () => {
  it.each(['recipient@example.com', '+1 (650) 253-0000'])('accepts %p', (value) => {
    expect(() => {
      assertSingleRecipient(value);
    }).not.toThrow();
  });

  it.each([
    'a@example.com,b@example.com',
    'a@example.com; b@example.com',
    'a@example.com b@example.com',
    'a@example.com\nb@example.com',
    'a@@example.com',
    'a@example.com@evil.example',
    'a@example.com, c@example.com',
    '<a@example.com>',
    '+16502530000,+16502530001',
  ])('rejects %p as more than one recipient', (value) => {
    expect(() => {
      assertSingleRecipient(value);
    }).toThrow(
      expect.objectContaining({ code: 'request.invalid_input', status: 400 }) as Error
    );
  });
});

describe('MessageRateGuard', () => {
  it('allows a send below every cap and counts the recipient bucket first', async () => {
    countActivities.mockResolvedValue(2);

    await expect(buildGuard().guard(action, recipient)).resolves.toBeUndefined();
    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: SentinelActivityTargetType.User,
        targetHash: await sha256(`message-send:recipient:${action}:${recipient}`),
        action,
        windowSeconds: 60,
      })
    );
  });

  it('rejects with 429 when the recipient is at the cap', async () => {
    countActivities.mockResolvedValueOnce(3);

    await expect(buildGuard().guard(action, recipient)).rejects.toMatchObject({
      code: 'request.message_rate_limited',
      status: 429,
    });
  });

  it('checks the tenant-wide bucket on every send', async () => {
    countActivities.mockResolvedValue(0);

    await buildGuard().guard(action, recipient);

    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({
        targetHash: await sha256(`message-send:global:${action}`),
        windowSeconds: messageSendGlobalLimit.windowSeconds,
      })
    );
  });

  it('rejects when the tenant-wide cap is reached even for a fresh recipient', async () => {
    // Recipient count is 0, global count is at the cap.
    countActivities.mockResolvedValueOnce(0).mockResolvedValueOnce(messageSendGlobalLimit.maxSends);

    await expect(buildGuard().guard(action, 'fresh@example.com')).rejects.toMatchObject({
      status: 429,
    });
  });

  it('checks the per-IP bucket only when an IP is supplied', async () => {
    countActivities.mockResolvedValue(0);

    await buildGuard().guard(action, recipient);
    const withoutIp = countActivities.mock.calls.length;

    await buildGuard().guard(action, recipient, ip);

    expect(withoutIp).toBe(2);
    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({
        targetHash: await sha256(`message-send:ip:${action}:${ip}`),
        windowSeconds: messageSendIpLimit.windowSeconds,
      })
    );
  });

  it('rejects when the caller IP is at the cap even for a fresh recipient', async () => {
    countActivities
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(messageSendIpLimit.maxSends);

    await expect(buildGuard().guard(action, 'fresh@example.com', ip)).rejects.toMatchObject({
      status: 429,
    });
  });

  it('rejects address lists and records nothing', async () => {
    await expect(
      withMessageRateGuard(
        buildGuard(),
        { action, recipient: 'a@example.com,b@example.com' },
        jest.fn()
      )
    ).rejects.toMatchObject({ code: 'request.invalid_input', status: 400 });

    expect(countActivities).not.toHaveBeenCalled();
    expect(insertActivity).not.toHaveBeenCalled();
  });

  it('records a successful send in every applicable bucket', async () => {
    await buildGuard().record(action, recipient, ip);

    expect(insertActivity).toHaveBeenCalledTimes(3);
    expect(insertActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: SentinelActivityTargetType.User,
        targetHash: await sha256(`message-send:recipient:${action}:${recipient}`),
        action,
        actionResult: SentinelActionResult.Success,
        decision: SentinelDecision.Allowed,
        payload: {},
      })
    );
  });

  it('fails open (does not throw) when one count query fails', async () => {
    // The recipient count fails, but the global count still succeeds below its cap.
    countActivities.mockRejectedValueOnce(new Error('db unavailable')).mockResolvedValue(0);

    await expect(buildGuard().guard(action, recipient)).resolves.toBeUndefined();
  });

  it('fails open (does not throw) when every count query fails', async () => {
    countActivities.mockRejectedValue(new Error('db unavailable'));

    await expect(buildGuard().guard(action, recipient)).resolves.toBeUndefined();
  });

  it('buckets email casing/whitespace variants together', async () => {
    countActivities.mockResolvedValue(0);
    const guard = buildGuard();

    await guard.guard(action, '  Foo@Example.com ');
    await guard.guard(action, 'foo@example.com');

    // Each guard() checks its recipient bucket then the tenant-wide one.
    expect(countActivities.mock.calls[0]?.[0].targetHash).toBe(
      countActivities.mock.calls[2]?.[0].targetHash
    );
  });

  it('buckets +tag and Gmail dot variants with the bare address', async () => {
    countActivities.mockResolvedValue(0);
    const guard = buildGuard();

    await guard.guard(action, 'Victim+tag@Gmail.com');
    await guard.guard(action, 'v.i.c.t.i.m+other@googlemail.com');
    await guard.guard(action, 'victim@gmail.com');

    const hashes = [0, 2, 4].map((index) => countActivities.mock.calls[index]?.[0].targetHash);
    expect(new Set(hashes).size).toBe(1);
  });

  it('buckets phone formatting variants together', async () => {
    countActivities.mockResolvedValue(0);
    const guard = buildGuard();

    await guard.guard(action, '+1 (650) 253-0000');
    await guard.guard(action, '16502530000');

    expect(countActivities.mock.calls[0]?.[0].targetHash).toBe(
      countActivities.mock.calls[2]?.[0].targetHash
    );
  });

  it('hashes the canonical recipient on both guard and record', async () => {
    countActivities.mockResolvedValue(0);
    const guard = buildGuard();

    await guard.guard(action, 'Foo+tag@Example.com');
    await guard.record(action, 'foo@example.com');

    expect(insertActivity.mock.calls[0]?.[0].targetHash).toBe(
      countActivities.mock.calls[0]?.[0].targetHash
    );
  });

  it('does not throw when recording the send fails', async () => {
    insertActivity.mockRejectedValue(new Error('db unavailable'));

    await expect(buildGuard().record(action, recipient)).resolves.toBeUndefined();
  });
});

describe('MessageRateGuard atomic reserve', () => {
  it('takes an advisory lock per bucket before counting and inserting', async () => {
    const { pool, queries } = buildPool([0, 0, 0]);
    const guard = new MessageRateGuard({ countActivities, insertActivity }, policy, pool);

    await expect(guard.reserve(action, recipient)).resolves.toHaveLength(2);
    expect(pool.transaction).toHaveBeenCalledTimes(1);
    // Two buckets (recipient + global) -> two locks, taken before any count.
    expect(
      queries.filter((query) => query.sql.includes('pg_advisory_xact_lock'))
    ).toHaveLength(2);
    expect(queries[0]?.sql).toContain('pg_advisory_xact_lock');
    expect(queries.filter((query) => query.sql.includes('insert into'))).toHaveLength(2);
    // The plain (non-transactional) query path is not used when a pool is present.
    expect(countActivities).not.toHaveBeenCalled();
  });

  it('rejects inside the transaction before inserting when a cap is reached', async () => {
    // Recipient count is over its cap, evalulated under the lock.
    const { pool, queries } = buildPool([policy.maxSendsPerRecipient]);
    const guard = new MessageRateGuard({ countActivities, insertActivity }, policy, pool);

    await expect(guard.reserve(action, recipient)).rejects.toMatchObject({
      code: 'request.message_rate_limited',
      status: 429,
    });
    expect(queries.filter((query) => query.sql.includes('insert into'))).toHaveLength(0);
  });

  it('fail opens with no reservations when the transaction itself fails', async () => {
    const pool = { transaction: jest.fn(async () => Promise.reject(new Error('db down'))) };
    const guard = new MessageRateGuard(
      { countActivities, insertActivity },
      policy,
      pool as never
    );

    await expect(guard.reserve(action, recipient)).resolves.toStrictEqual([]);
  });

  it('deletes the reservations on release', async () => {
    const { pool, queries } = buildPool();
    const guard = new MessageRateGuard({ countActivities, insertActivity }, policy, pool);

    await guard.release(['id-1', 'id-2']);

    expect(queries.at(-1)?.sql).toContain('delete from');
  });
});

describe('withMessageRateGuard', () => {
  it('sends and records when under the cap', async () => {
    countActivities.mockResolvedValue(0);
    const send = jest.fn().mockResolvedValueOnce('sent');

    await expect(withMessageRateGuard(buildGuard(), { action, recipient }, send)).resolves.toBe(
      'sent'
    );
    expect(send).toHaveBeenCalledTimes(1);
    // Recipient + tenant-wide buckets.
    expect(insertActivity).toHaveBeenCalledTimes(2);
  });

  it('does not send when over the cap', async () => {
    countActivities.mockResolvedValueOnce(3);
    const send = jest.fn();

    await expect(
      withMessageRateGuard(buildGuard(), { action, recipient }, send)
    ).rejects.toMatchObject({ status: 429 });
    expect(send).not.toHaveBeenCalled();
    expect(insertActivity).not.toHaveBeenCalled();
  });

  it('invokes onRateLimited then rethrows when over the cap', async () => {
    countActivities.mockResolvedValueOnce(3);
    const send = jest.fn();
    const onRateLimited = jest.fn();

    await expect(
      withMessageRateGuard(buildGuard(), { action, recipient, onRateLimited }, send)
    ).rejects.toMatchObject({ code: 'request.message_rate_limited', status: 429 });
    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not invoke onRateLimited when under the cap', async () => {
    countActivities.mockResolvedValue(0);
    const send = jest.fn().mockResolvedValueOnce('sent');
    const onRateLimited = jest.fn();

    await withMessageRateGuard(buildGuard(), { action, recipient, onRateLimited }, send);
    expect(onRateLimited).not.toHaveBeenCalled();
  });

  it('releases the reservation and rethrows when the send fails', async () => {
    const { pool, queries } = buildPool([0, 0]);
    const guard = new MessageRateGuard({ countActivities, insertActivity }, policy, pool);
    const send = jest.fn(async () => Promise.reject(new Error('smtp down')));

    await expect(
      withMessageRateGuard(guard, { action, recipient }, send)
    ).rejects.toThrow('smtp down');

    expect(queries.at(-1)?.sql).toContain('delete from');
  });

  it('still sends when the rate-limit query fails (fails open)', async () => {
    countActivities.mockRejectedValue(new Error('db unavailable'));
    const send = jest.fn().mockResolvedValueOnce('sent');

    await expect(withMessageRateGuard(buildGuard(), { action, recipient }, send)).resolves.toBe(
      'sent'
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('buildMessageRateGuard', () => {
  it('uses the system default policy when no override is set', async () => {
    getMessageRateLimitOverride.mockResolvedValueOnce(null);
    countActivities.mockResolvedValue(0);

    const guard = await buildMessageRateGuard(buildFactoryQueries());
    await guard.guard(action, recipient);

    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({ windowSeconds: defaultMessageRateLimitPolicy.sendWindow })
    );
  });

  it('merges a partial override over the system default per field', async () => {
    // Override only the cap; the window is left to fall back to the system default.
    getMessageRateLimitOverride.mockResolvedValueOnce({ maxSendsPerRecipient: 100 });
    // A count that would block at the default cap (10) but is allowed under the overridden cap (100).
    countActivities.mockResolvedValue(50);

    const guard = await buildMessageRateGuard(buildFactoryQueries());

    await expect(guard.guard(action, recipient)).resolves.toBeUndefined();
    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({ windowSeconds: defaultMessageRateLimitPolicy.sendWindow })
    );
  });

  it('applies an overridden window', async () => {
    getMessageRateLimitOverride.mockResolvedValueOnce({ sendWindow: 60 });
    countActivities.mockResolvedValue(0);

    const guard = await buildMessageRateGuard(buildFactoryQueries());
    await guard.guard(action, recipient);

    expect(countActivities).toHaveBeenCalledWith(expect.objectContaining({ windowSeconds: 60 }));
  });

  it('falls back to the system default when the override read fails (fails open)', async () => {
    getMessageRateLimitOverride.mockRejectedValueOnce(new Error('cache unavailable'));
    countActivities.mockResolvedValue(0);

    const guard = await buildMessageRateGuard(buildFactoryQueries());

    await expect(guard.guard(action, recipient)).resolves.toBeUndefined();
    expect(countActivities).toHaveBeenCalledWith(
      expect.objectContaining({ windowSeconds: defaultMessageRateLimitPolicy.sendWindow })
    );
  });

  it('passes the pool through for atomic reservations', async () => {
    getMessageRateLimitOverride.mockResolvedValueOnce(null);
    const { pool } = buildPool([0, 0]);

    const guard = await buildMessageRateGuard({ ...buildFactoryQueries(), pool: pool as never });
    await guard.reserve(action, recipient);

    expect(pool.transaction).toHaveBeenCalledTimes(1);
  });
});
