import {
  type MessageRateLimitPolicy,
  type SentinelActivityAction,
  SentinelActionResult,
  SentinelActivityTargetType,
  SentinelDecision,
  defaultMessageRateLimitPolicy,
} from '@logto/schemas';
import { generateStandardId, parsePhoneNumber } from '@logto/shared';
import { trySafe } from '@silverhand/essentials';
import { sql, type CommonQueryMethods } from '@silverhand/slonik';
import { sha256 } from 'hash-wasm';

import RequestError from '#src/errors/RequestError/index.js';
import { type createLogtoConfigQueries } from '#src/queries/logto-config.js';
import { createSentinelActivitiesQueries } from '#src/queries/sentinel-activities.js';

type SentinelActivitiesQueries = ReturnType<typeof createSentinelActivitiesQueries>;

type MessageRateGuardQueries = Pick<
  SentinelActivitiesQueries,
  'countActivities' | 'insertActivity'
>;

type LogtoConfigQueries = ReturnType<typeof createLogtoConfigQueries>;

/**
 * A per-IP cap on outbound messages for one action. Anonymous code-send endpoints are reachable
 * without authentication, so the per-recipient cap alone lets one caller fan out to as many
 * recipients as it likes — enough to drive an SMS bill or bombard a mail domain. This bounds the
 * same window at the caller instead.
 *
 * Generous for real users behind a shared NAT (a household, an office) while still far below what
 * an automated fan-out needs.
 */
export const messageSendIpLimit = Object.freeze({ windowSeconds: 3600, maxSends: 20 });

/**
 * A per-tenant cap on outbound messages for one action, across all recipients and callers. This is
 * the backstop that survives an attacker rotating source addresses; it exists so the largest
 * possible damage in one window is bounded regardless of how the other limits are evaded.
 */
export const messageSendGlobalLimit = Object.freeze({ windowSeconds: 3600, maxSends: 300 });

/** Domains whose local parts are case- and dot-insensitive (Google treats them as one mailbox). */
const dotFoldedEmailDomains = new Set(['gmail.com', 'googlemail.com']);

/**
 * Canonicalizes a recipient so casing/formatting variants of the same address share one rate-limit
 * bucket — otherwise the per-recipient cap is trivially bypassed by re-casing an email,
 * reformatting a phone number, adding a `+tag`, or inserting dots in a Gmail address. Emails are
 * lower-cased, with the `+tag` suffix and (for Google domains) dots dropped from the local part;
 * everything else is treated as a phone number and reduced to its E.164 digits (the form Logto
 * stores), falling back to the trimmed input when it is not a valid number.
 *
 * This only changes the bucket key: the caller still sends to the address as given.
 */
export const canonicalizeRecipient = (recipient: string): string => {
  const trimmed = recipient.trim();
  // Email is the only messaging recipient that contains `@`; anything else is a phone number.
  if (!trimmed.includes('@')) {
    return parsePhoneNumber(trimmed);
  }

  const at = trimmed.lastIndexOf('@');
  const rawDomain = trimmed.slice(at + 1).toLowerCase();
  // `googlemail.com` and `gmail.com` are the same mailbox.
  const domain = rawDomain === 'googlemail.com' ? 'gmail.com' : rawDomain;
  const [local = ''] = trimmed.slice(0, at).split('+');
  const normalizedLocal = dotFoldedEmailDomains.has(domain) ? local.replaceAll('.', '') : local;

  return `${normalizedLocal.toLowerCase()}@${domain}`;
};

/** Characters that can turn one recipient field into several addresses or headers. */
const unsafeRecipientCharacters = /[\s,;<>"()\\:[\]]/;

/**
 * Asserts that `recipient` is exactly one address.
 *
 * @remarks
 * The connectors hand the recipient straight to the mail/SMS provider, and a provider that accepts
 * address lists would deliver to every address while the guard counted one. Rejecting the whole
 * request is the only safe reading: the cap is per recipient, so a list cannot be guarded at all.
 *
 * @throws {RequestError} 400 when the value is not exactly one email address or phone number.
 */
export const assertSingleRecipient = (recipient: string): void => {
  const trimmed = recipient.trim();

  const isSingleAddress = trimmed.includes('@')
    ? trimmed.split('@').length === 2 && !unsafeRecipientCharacters.test(trimmed)
    : !trimmed.includes(',') && !trimmed.includes(';');

  if (!isSingleAddress) {
    throw new RequestError({
      code: 'request.invalid_input',
      status: 400,
      details: 'Exactly one recipient is required.',
    });
  }
};

/** Hashes a bucket key (recipient, IP, or tenant) into the `targetHash` the activity store keys on. */
const hashKey = async (key: string): Promise<string> => sha256(key);

type Bucket = {
  /** Stable, unhashed identifier of the bucket; also used for lock ordering. */
  key: string;
  targetHash: string;
  windowSeconds: number;
  maxSends: number;
};

/**
 * A mandatory, system-level rate limit on outbound messages (verification codes, organization
 * invitations) keyed by recipient, caller IP, and tenant. Separate from the identifier
 * {@link Sentinel} (which throttles failed verification attempts): this throttles *successful
 * sends* to protect recipients from spam and the tenant from SMS toll fraud. Its limits come from
 * {@link defaultMessageRateLimitPolicy}, {@link messageSendIpLimit} and {@link messageSendGlobalLimit};
 * only the per-recipient policy is tenant-overridable.
 *
 * Reuses the `sentinel_activities` table as the activity store via the shared queries. When a pool
 * is supplied, {@link reserve} evaluates and records in one transaction holding a per-bucket
 * advisory lock, so concurrent requests cannot all read a count below the cap and then each send.
 */
export class MessageRateGuard {
  constructor(
    private readonly queries: MessageRateGuardQueries,
    private readonly policy: MessageRateLimitPolicy = defaultMessageRateLimitPolicy,
    private readonly pool?: CommonQueryMethods
  ) {}

  /** The buckets whose cap applies to one send of `action` to `recipient` from `ip`. */
  private async getBuckets(
    action: SentinelActivityAction,
    recipient: string,
    ip?: string
  ): Promise<Bucket[]> {
    const recipientKey = `message-send:recipient:${action}:${canonicalizeRecipient(recipient)}`;
    const buckets: Bucket[] = [
      {
        key: recipientKey,
        targetHash: await hashKey(recipientKey),
        windowSeconds: this.policy.sendWindow,
        maxSends: this.policy.maxSendsPerRecipient,
      },
      {
        key: `message-send:global:${action}`,
        targetHash: await hashKey(`message-send:global:${action}`),
        windowSeconds: messageSendGlobalLimit.windowSeconds,
        maxSends: messageSendGlobalLimit.maxSends,
      },
    ];

    if (ip) {
      buckets.push({
        key: `message-send:ip:${action}:${ip}`,
        targetHash: await hashKey(`message-send:ip:${action}:${ip}`),
        windowSeconds: messageSendIpLimit.windowSeconds,
        maxSends: messageSendIpLimit.maxSends,
      });
    }

    return buckets;
  }

  /**
   * Throws a 429 {@link RequestError} if another send to `recipient` (or from `ip`, or in the
   * tenant overall) for `action` would exceed a cap. Call before performing the send.
   */
  async guard(action: SentinelActivityAction, recipient: string, ip?: string): Promise<void> {
    assertSingleRecipient(recipient);

    for (const bucket of await this.getBuckets(action, recipient, ip)) {
      // Fail open: this is a best-effort spam guard, not a hard dependency of the send flow. If one
      // count query fails, the other buckets still apply rather than the send failing outright.
      const count = await trySafe(
        this.queries.countActivities({
          targetType: SentinelActivityTargetType.User,
          targetHash: bucket.targetHash,
          action,
          windowSeconds: bucket.windowSeconds,
        })
      );

      if (count !== undefined && count >= bucket.maxSends) {
        // Dedicated code (not the generic `request.rate_limited`) so a send throttle is distinctly
        // identifiable in the audit log and to API consumers, mirroring the verify-time lockout's
        // own `session.verification_blocked_too_many_attempts`.
        throw new RequestError({ code: 'request.message_rate_limited', status: 429 });
      }
    }
  }

  /** Record a successful send so it counts toward every cap that applies to it. */
  async record(action: SentinelActivityAction, recipient: string, ip?: string): Promise<void> {
    assertSingleRecipient(recipient);

    for (const bucket of await this.getBuckets(action, recipient, ip)) {
      // Best-effort: a failure to record must not surface to the caller after the message was sent.
      await trySafe(
        this.queries.insertActivity({
          id: generateStandardId(),
          targetType: SentinelActivityTargetType.User,
          targetHash: bucket.targetHash,
          action,
          actionResult: SentinelActionResult.Success,
          payload: {},
          decision: SentinelDecision.Allowed,
        })
      );
    }
  }

  /**
   * Atomically checks every applicable cap and records the send reservations, returning the
   * inserted activity ids so a failed send can give them back via {@link release}.
   *
   * @remarks
   * With a pool, the count and the insert run in one transaction that first takes a transaction-
   * scoped advisory lock per bucket. Without it, this degrades to the old count-then-record
   * sequence and the race remains — the pool is always present in the real callers.
   *
   * Database errors fail open (no reservation, send allowed) except for the guard's own 429/400,
   * which are user-facing rejections rather than infrastructure faults.
   */
  async reserve(
    action: SentinelActivityAction,
    recipient: string,
    ip?: string
  ): Promise<readonly string[]> {
    assertSingleRecipient(recipient);
    const buckets = await this.getBuckets(action, recipient, ip);

    if (!this.pool) {
      await this.guard(action, recipient, ip);
      await this.record(action, recipient, ip);

      return buckets.map(() => generateStandardId());
    }

    try {
      return await this.pool.transaction(async (connection) => {
        // Sorted so two requests touching the same buckets always take the locks in the same
        // order; an unsorted order lets them deadlock against each other.
        for (const { key } of [...buckets].sort((left, right) => left.key.localeCompare(right.key))) {
          await connection.query(
            sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`
          );
        }

        const queries = createSentinelActivitiesQueries(connection);
        const ids: string[] = [];

        for (const bucket of buckets) {
          const count = await queries.countActivities({
            targetType: SentinelActivityTargetType.User,
            targetHash: bucket.targetHash,
            action,
            windowSeconds: bucket.windowSeconds,
          });

          if (count >= bucket.maxSends) {
            // Aborts the transaction, discarding nothing but the locks: no row has been written
            // for this attempt yet.
            throw new RequestError({ code: 'request.message_rate_limited', status: 429 });
          }

          const id = generateStandardId();
          await queries.insertActivity({
            id,
            targetType: SentinelActivityTargetType.User,
            targetHash: bucket.targetHash,
            action,
            actionResult: SentinelActionResult.Success,
            payload: {},
            decision: SentinelDecision.Allowed,
          });
          ids.push(id);
        }

        return ids;
      });
    } catch (error) {
      if (error instanceof RequestError && [400, 429].includes(error.status)) {
        throw error;
      }

      // Fail open, like `guard()`: a database fault must not block a legitimate send.
      return [];
    }
  }

  /** Give back reservations made by {@link reserve} when the send itself failed. */
  async release(ids: readonly string[]): Promise<void> {
    if (!this.pool || ids.length === 0) {
      return;
    }

    await trySafe(
      this.pool.query(sql`
        delete from ${sql.identifier(['sentinel_activities'])}
        where id = any(${sql.array([...ids], 'varchar')})
      `)
    );
  }
}

/**
 * Builds a {@link MessageRateGuard} with the effective policy for the current tenant: the
 * system-wide {@link defaultMessageRateLimitPolicy} with any per-field values from the internal,
 * ops-only `messageRateLimitOverride` config applied on top. The override is read through the
 * tenant config cache, so the common (no-override) path adds no per-send database hit.
 */
export const buildMessageRateGuard = async (queries: {
  sentinelActivities: MessageRateGuardQueries;
  logtoConfigs: Pick<LogtoConfigQueries, 'getMessageRateLimitOverride'>;
  /** Enables the atomic {@link MessageRateGuard.reserve}; pass the tenant pool in real callers. */
  pool?: CommonQueryMethods;
}): Promise<MessageRateGuard> => {
  // Fail open: a failed override read must not block a legitimate send, mirroring the guard's own
  // best-effort count query. `trySafe` returns `undefined` on error, so we fall back to the default.
  const override = await trySafe(queries.logtoConfigs.getMessageRateLimitOverride());
  const policy: MessageRateLimitPolicy = override
    ? { ...defaultMessageRateLimitPolicy, ...override }
    : defaultMessageRateLimitPolicy;

  return new MessageRateGuard(queries.sentinelActivities, policy, queries.pool);
};

/**
 * Wraps a message send with the {@link MessageRateGuard}: rejects with a 429 before sending if any
 * applicable cap is reached, reserves the send atomically, performs the send, and releases the
 * reservation if the send fails.
 *
 * A failed `send()` is not left recorded (failed sends don't count toward the cap). A failure to
 * record after a successful send does not roll back the send.
 */
export const withMessageRateGuard = async <T>(
  guard: MessageRateGuard,
  {
    action,
    recipient,
    ip,
    onRateLimited,
  }: {
    action: SentinelActivityAction;
    recipient: string;
    /** The caller's IP, when the route has one; enables the per-IP cap. */
    ip?: string;
    /**
     * Invoked when the guard rejects the send as over a cap, just before the 429 is rethrown.
     * End-user-facing routes use it to emit the `Message.RateLimited` exception hook context;
     * callers without a request context (e.g. library-level senders) omit it.
     */
    onRateLimited?: () => void;
  },
  send: () => Promise<T>
): Promise<T> => {
  let reservations: readonly string[];

  try {
    reservations = await guard.reserve(action, recipient, ip);
  } catch (error) {
    // Only a cap rejection (429) or an invalid recipient (400) is a caller-facing rejection; don't
    // emit the hook for an unexpected error from the guard.
    if (error instanceof RequestError && error.status === 429) {
      onRateLimited?.();
    }
    throw error;
  }

  try {
    return await send();
  } catch (error) {
    // The message was not sent, so it must not consume the recipient's (or the caller's) budget.
    await guard.release(reservations);
    throw error;
  }
};
