import { OidcModelInstances, OidcSessionExtensions, TrustedDevices } from '@logto/schemas';
import { deduplicate } from '@silverhand/essentials';
import { sql, type CommonQueryMethods, type SqlSqlToken } from '@silverhand/slonik';

import type Queries from '#src/tenants/Queries.js';
import { convertToIdentifiers } from '#src/utils/sql.js';

const { table, fields } = convertToIdentifiers(OidcModelInstances);
const sessionExtensions = convertToIdentifiers(OidcSessionExtensions);
const trustedDevices = convertToIdentifiers(TrustedDevices);

const sessionModelName = 'Session';

/**
 * Models whose instances are bound to a grant. `AuthorizationCode` and the other short-lived
 * instances carry the account ID too, so they are revoked as well: an unexchanged code must not
 * outlive the access it was issued for.
 */
const grantBoundModelNames = [
  'AccessToken',
  'RefreshToken',
  'AuthorizationCode',
  'DeviceCode',
  'BackchannelAuthenticationRequest',
] as const;

/** Bounds the rows each revocation statement deletes. */
const revokeBatchSize = 2000;
/** Safety valve so a revocation request stays bounded even for pathological instance counts. */
const maxRevokeBatchIterations = 1000;
/** Fixed-length array to drive the bounded batch loop without a mutable counter. */
const revokeBatchIterations = Array.from({ length: maxRevokeBatchIterations });

export type RevokeUserSessionsAndGrantsOptions = {
  /**
   * Keep the OIDC session with this `uid`, together with the grants it authorizes and the tokens
   * bound to those grants. Used by flows where the user changes their own credential: everything
   * else they are signed in with is revoked, the current browser is not.
   */
  keepSessionUid?: string;
};

/**
 * Extract the grant IDs a session authorizes from its payload, without assuming a valid shape:
 * the payload is JSON persisted by the adapter, and a malformed one must not block revocation.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const extractGrantIds = (payload: unknown): string[] => {
  if (!isRecord(payload) || !isRecord(payload.authorizations)) {
    return [];
  }

  const grantIds = Object.values(payload.authorizations).flatMap((authorization) =>
    isRecord(authorization) &&
    typeof authorization.grantId === 'string' &&
    authorization.grantId.length > 0
      ? [authorization.grantId]
      : []
  );

  return deduplicate(grantIds);
};

const findSessionGrantIds = async (
  pool: CommonQueryMethods,
  userId: string,
  sessionUid: string
) => {
  const session = await pool.maybeOne<{ payload: unknown }>(sql`
    select ${fields.payload}
    from ${table}
    where ${fields.modelName} = ${sessionModelName}
      and ${fields.payloadAccountId} = ${userId}
      and ${fields.payloadUid} = ${sessionUid}
    limit 1
  `);

  return extractGrantIds(session?.payload);
};

/**
 * Delete the instances of one model for a user in bounded batches until none remain.
 *
 * The ID is only unique within a model name (the table's primary key is
 * `(tenant_id, model_name, id)`), so the batch matches on the `(model_name, id)` pair instead of
 * the ID alone.
 */
const createBatchRevoker = (pool: CommonQueryMethods) => {
  const batchRevoke = async (modelName: string, userId: string, extraCondition: SqlSqlToken) => {
    for (const _ of revokeBatchIterations) {
      // eslint-disable-next-line no-await-in-loop -- revocation batches must run serially to keep each delete bounded
      const { rowCount } = await pool.query(sql`
        delete from ${table}
        where (${fields.modelName}, ${fields.id}) in (
          select ${fields.modelName}, ${fields.id}
          from ${table}
          where ${fields.modelName} = ${modelName}
            and ${fields.payloadAccountId} = ${userId}
            ${extraCondition}
          limit ${revokeBatchSize}
        )
      `);

      if (!rowCount) {
        return;
      }
    }

    /**
     * Unlike a best-effort cleanup, a revocation must not report success while the user still
     * holds a credential, so the cap is surfaced to the caller instead of being logged and
     * swallowed.
     */
    throw new Error(
      `Revoking ${modelName} instances for accountId ${userId} did not finish within ${maxRevokeBatchIterations} batches.`
    );
  };

  return batchRevoke;
};

/**
 * Revoke every credential a user holds in the current tenant: their OIDC sessions, grants,
 * access and refresh tokens (plus the short-lived codes bound to those grants), the session
 * extensions the Console reads, and their trusted devices.
 *
 * Call this whenever the authority granted to a user changes — a password or MFA reset, a
 * membership removal, an organization role demotion — or the user keeps a refresh token that
 * resolves to the scopes they had before the change.
 *
 * Tenant isolation comes from the tenant-scoped pool, which is row-level-security bound, the same
 * way the OIDC instance queries in `queries/oidc-model-instance.ts` and `queries/trusted-device.ts`
 * rely on it.
 */
export const revokeUserSessionsAndGrants = async (
  { pool }: Pick<Queries, 'pool'>,
  userId: string,
  { keepSessionUid }: RevokeUserSessionsAndGrantsOptions = {}
): Promise<void> => {
  const batchRevoke = createBatchRevoker(pool);
  const keptGrantIds = keepSessionUid
    ? await findSessionGrantIds(pool, userId, keepSessionUid)
    : [];

  await batchRevoke(
    sessionModelName,
    userId,
    keepSessionUid ? sql`and ${fields.payloadUid} is distinct from ${keepSessionUid}` : sql``
  );

  await batchRevoke(
    'Grant',
    userId,
    keptGrantIds.length > 0
      ? sql`and not (${fields.id} = any(${sql.array(keptGrantIds, 'varchar')}))`
      : sql``
  );

  for (const modelName of grantBoundModelNames) {
    // eslint-disable-next-line no-await-in-loop -- a model's batches must finish before the next model starts
    await batchRevoke(
      modelName,
      userId,
      keptGrantIds.length > 0
        ? sql`and (${fields.payloadGrantId} is null or not (${fields.payloadGrantId} = any(${sql.array(keptGrantIds, 'varchar')})))`
        : sql``
    );
  }

  await pool.query(sql`
    delete from ${sessionExtensions.table}
    where ${sessionExtensions.fields.accountId} = ${userId}
    ${keepSessionUid ? sql`and ${sessionExtensions.fields.sessionUid} <> ${keepSessionUid}` : sql``}
  `);

  await pool.query(sql`
    delete from ${trustedDevices.table}
    where ${trustedDevices.fields.userId} = ${userId}
  `);
};
