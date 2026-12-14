/* eslint-disable max-lines */
import type { User, CreateUser } from '@logto/schemas';
import { MfaFactor, Users, UserSsoIdentities } from '@logto/schemas';
import { PhoneNumberParser } from '@logto/shared';
import { cond, conditionalArray, type Nullable, pick } from '@silverhand/essentials';
import type { CommonQueryMethods } from '@silverhand/slonik';
import { sql } from '@silverhand/slonik';

import { buildUpdateWhereWithPool } from '#src/database/update-where.js';
import { DeletionError, UpdateError } from '#src/errors/SlonikError/index.js';
import assertThat from '#src/utils/assert-that.js';
import type { Search } from '#src/utils/search.js';
import { buildConditionsFromSearch } from '#src/utils/search.js';
import type { OmitAutoSetFields } from '#src/utils/sql.js';
import { conditionalSql, convertToIdentifiers } from '#src/utils/sql.js';
import { validatePhoneNumber } from '#src/utils/user.js';

import { buildInsertIntoWithPool } from '../database/insert-into.js';

const { table, fields } = convertToIdentifiers(Users);

/**
 * The conditions that connected with `and` operator for finding users. It supports the
 * following:
 *
 * - `search`: The search conditions. It can be combined with various search fields and
 * match modes.
 * - `relation`: The relation conditions. It can be used to find users that have or don't
 * have a relation with another table. Note that the relation field is the raw field name
 * in the database, not the camel case one.
 * - `identity`: The exact external identity condition. Social identities are matched by connector
 * target and social user ID; enterprise SSO identities are matched by issuer and identity ID.
 * - `customData`: The raw JSON object strings to match against `users.custom_data` using JSONB
 * containment (`@>`). Values within one object are combined with AND, multiple values are
 * combined with OR, and the whole condition is combined with other conditions using AND.
 *
 * @example
 * ```ts
 * // Find users that have a relation with the table `foo` and the field `bar` is `baz`.
 * { relation: { table: 'foo', field: 'bar', value: 'baz', type: 'exists' } }
 * ```
 * @see {@link Search} for more information about the search conditions.
 */
export type UserConditions = {
  search?: Search;
  identity?: {
    type: 'social' | 'sso';
    provider: string;
    identityId: string;
  };
  relation?: {
    table: string;
    field: string;
    value: string;
    type: 'exists' | 'not exists';
  };
  customData?: readonly string[];
};

/**
 * The schema field keys that can be used for searching users. For the actual field names,
 * see {@link Users.fields} and {@link userSearchFields}.
 */
export const userSearchKeys = Object.freeze([
  'id',
  'primaryEmail',
  'primaryPhone',
  'username',
  'name',
] satisfies Array<keyof User>);

/**
 * The actual database field names that can be used for searching users. For the schema field
 * keys, see {@link userSearchKeys}.
 */
export const userSearchFields = Object.freeze(Object.values(pick(Users.fields, ...userSearchKeys)));

/**
 * Write a full `mfa_verifications` array without rolling back single-use or monotonic state.
 *
 * Callers build the array from an earlier read, so a concurrent assertion or backup-code
 * consumption may have committed in between. The merge runs inside the `UPDATE` against the
 * current row: for an incoming entry whose `id` and `type` match a stored entry, the stored
 * WebAuthn `counter` and TOTP `lastUsedTimeStep` win when they are higher, and a stored backup
 * code's non-empty `usedAt` is kept. Entries the caller omitted are removed.
 */
const mergeMfaVerificationsSql = (
  mfaVerifications: NonNullable<CreateUser['mfaVerifications']>
) => sql`
  (
    select coalesce(
      jsonb_agg(
        case
          when existing.item is null then incoming.item
          when incoming.item->>'type' = ${MfaFactor.WebAuthn}
            and jsonb_typeof(existing.item->'counter') = 'number'
            and (
              coalesce(jsonb_typeof(incoming.item->'counter'), '') <> 'number'
              or (existing.item->>'counter')::numeric > (incoming.item->>'counter')::numeric
            )
            then incoming.item || jsonb_build_object('counter', existing.item->'counter')
          when incoming.item->>'type' = ${MfaFactor.TOTP}
            and jsonb_typeof(existing.item->'lastUsedTimeStep') = 'number'
            and (
              coalesce(jsonb_typeof(incoming.item->'lastUsedTimeStep'), '') <> 'number'
              or (existing.item->>'lastUsedTimeStep')::numeric
                > (incoming.item->>'lastUsedTimeStep')::numeric
            )
            then incoming.item || jsonb_build_object(
              'lastUsedTimeStep', existing.item->'lastUsedTimeStep'
            )
          when incoming.item->>'type' = ${MfaFactor.BackupCode}
            and jsonb_typeof(incoming.item->'codes') = 'array'
            and jsonb_typeof(existing.item->'codes') = 'array'
            then jsonb_set(
              incoming.item,
              '{codes}',
              coalesce(
                (
                  select jsonb_agg(
                    case
                      when coalesce(code_item->>'usedAt', '') = ''
                        then coalesce(
                          code_item || (
                            select jsonb_build_object('usedAt', stored_code->'usedAt')
                            from jsonb_array_elements(existing.item->'codes') as stored(stored_code)
                            where stored_code->>'code' = code_item->>'code'
                              and coalesce(stored_code->>'usedAt', '') <> ''
                            limit 1
                          ),
                          code_item
                        )
                      else code_item
                    end
                    order by code_ordinal
                  )
                  from jsonb_array_elements(incoming.item->'codes')
                    with ordinality as incoming_code(code_item, code_ordinal)
                ),
                '[]'::jsonb
              )
            )
          else incoming.item
        end
        order by incoming.ordinal
      ),
      '[]'::jsonb
    )
    from jsonb_array_elements(${JSON.stringify(mfaVerifications)}::jsonb)
      with ordinality as incoming(item, ordinal)
    left join lateral (
      select stored_item as item
      from jsonb_array_elements(coalesce(${fields.mfaVerifications}::jsonb, '[]'::jsonb))
        as current_mfa(stored_item)
      where stored_item->>'id' = incoming.item->>'id'
        and stored_item->>'type' = incoming.item->>'type'
      limit 1
    ) as existing on true
  )
`;

const updateMfaVerificationsById = async (
  connection: CommonQueryMethods,
  id: string,
  mfaVerifications: NonNullable<CreateUser['mfaVerifications']>
) => {
  const user = await connection.maybeOne<User>(sql`
    update ${table}
    set ${fields.mfaVerifications} = ${mergeMfaVerificationsSql(mfaVerifications)}
    where ${fields.id} = ${id}
    returning *
  `);

  assertThat(user, new UpdateError(Users, { where: { id } }));

  return user;
};

export const createUserQueries = (pool: CommonQueryMethods) => {
  const findUserByUsername = async (username: string, caseSensitive: boolean) =>
    pool.maybeOne<User>(sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      ${
        caseSensitive
          ? sql`where ${fields.username}=${username}`
          : sql`where ${fields.usernameLower}=lower(${username})`
      }
    `);

  const findUserByEmail = async (email: string) =>
    pool.maybeOne<User>(sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.primaryEmailLower}=lower(${email})
    `);

  /**
   * Find user by phone with exact match.
   */
  const findUserByPhone = async (phone: string) =>
    pool.maybeOne<User>(sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.primaryPhone}=${phone}
    `);

  /**
   * Find user by phone with normalized match.
   *
   * @remarks
   * In some countries, local phone numbers are often entered with a leading '0'.
   * However, in the international format that includes the country code, this leading '0' should be removed.
   * The previous implementation did not handle this correctly, causing the combination of country code + 0 + local number
   *  to be treated as different from country code + local number in the Logto system.
   * Both formats should be considered the same phone number.
   *
   * To address this, this function will:
   *
   * 1. Normalize the input phone number by separating it into a standard country code and a local number without the leading '0'.
   * 2. Query the user by the phone number both with and without the leading '0'.
   *  If one match is found, return that account. If multiple matches exist (e.g., a user registered two accounts with the same phone number, one with a leading '0' and one without), return the exact match.
   * 3. If the phone number cannot be normalized, attempt to find it with an exact match.
   *
   * @example
   * - DB: 61 0412 345 678
   * - input: 61 412 345 678
   * - return : user with 61 0412 345 678
   *
   * @example
   * - DB: 61 412 345 678
   * - input: 61 0412 345 678
   * - return : user with 61 412 345 678
   *
   * @example
   * - DB: 61 0412 345 678, 61 412 345 678
   * - input: 61 0412 345 678
   * - return : user with 61 0412 345 678
   */
  const findUserByNormalizedPhone = async (phone: string): Promise<Nullable<User>> => {
    const phoneNumberParser = new PhoneNumberParser(phone);

    const { internationalNumber, internationalNumberWithLeadingZero, isValid } = phoneNumberParser;

    // If the phone number is not a valid international phone number, return the user with the exact match.
    if (!isValid || !internationalNumber || !internationalNumberWithLeadingZero) {
      return findUserByPhone(phone);
    }

    const users = await pool.any<User>(sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.primaryPhone}=${internationalNumber}
      or ${fields.primaryPhone}=${internationalNumberWithLeadingZero}
      order by ${fields.createdAt} desc
    `);

    if (users.length === 0) {
      return null;
    }

    // If only one user is found, return that user.
    if (users.length === 1) {
      return users[0] ?? null;
    }

    // Incase user has created two different accounts with the same phone number, one with leading '0' and one without.
    // If more than one user is found, return the user with the exact match.
    // Otherwise, return the first found user, which should be the be the latest one.
    return users.find((user) => user.primaryPhone === phone) ?? users[0] ?? null;
  };

  const findUserById = async (id: string): Promise<User> =>
    pool.one<User>(sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.id}=${id}
    `);

  const findUserStatusById = async (id: string) =>
    pool.maybeOne<Pick<User, 'id' | 'isSuspended'>>(sql`
      select ${fields.id}, ${fields.isSuspended}
      from ${table}
      where ${fields.id}=${id}
    `);

  const findUserByIdentity = async (target: string, userId: string) =>
    pool.maybeOne<User>(
      sql`
        select ${sql.join(Object.values(fields), sql`,`)}
        from ${table}
        where ${fields.identities}::json#>>array[${target}, 'userId'] = ${userId}
      `
    );

  const hasUser = async (username: string, caseSensitive: boolean, excludeUserId?: string) =>
    pool.exists(sql`
      select ${fields.id}
      from ${table}
      ${
        caseSensitive
          ? sql`where ${fields.username}=${username}`
          : sql`where ${fields.usernameLower}=lower(${username})`
      }
      ${conditionalSql(excludeUserId, (id) => sql`and ${fields.id}<>${id}`)}
    `);

  /**
   * Groups of usernames that collide once compared case-insensitively (i.e. would clash under a
   * case-insensitive policy). Each row is one `lower(username)` value shared by more than one user,
   * with the colliding user ids. Ordered oldest-group-first and capped by `limit` for sampling.
   */
  const findUsernameCaseConflicts = async (limit: number) =>
    pool.any<{ usernameLower: string; userIds: string[] }>(sql`
      select ${fields.usernameLower} as "usernameLower",
             array_agg(${fields.id}) as "userIds"
      from ${table}
      where ${fields.usernameLower} is not null
      group by ${fields.usernameLower}
      having count(*) > 1
      order by min(${fields.createdAt})
      limit ${limit}
    `);

  /** Total number of case-insensitive username collision groups (see {@link findUsernameCaseConflicts}). */
  const countUsernameCaseConflicts = async () =>
    pool.oneFirst<number>(sql`
      select count(*)::int from (
        select 1
        from ${table}
        where ${fields.usernameLower} is not null
        group by ${fields.usernameLower}
        having count(*) > 1
      ) as conflicts
    `);

  const hasUserWithId = async (id: string) =>
    pool.exists(sql`
      select ${fields.id}
      from ${table}
      where ${fields.id}=${id}
    `);

  const hasUserWithEmail = async (email: string, excludeUserId?: string) =>
    pool.exists(sql`
      select ${fields.primaryEmail}
      from ${table}
      where ${fields.primaryEmailLower}=lower(${email})
      ${conditionalSql(excludeUserId, (id) => sql`and ${fields.id}<>${id}`)}
    `);

  /**
   * Checks if a user exists in the database with an exact match on their phone number.
   */
  const hasUserWithPhone = async (phone: string, excludeUserId?: string) =>
    pool.exists(sql`
      select ${fields.primaryPhone}
      from ${table}
      where ${fields.primaryPhone}=${phone}
      ${conditionalSql(excludeUserId, (id) => sql`and ${fields.id}<>${id}`)}
    `);

  /**
   * Checks if a user exists in the database with a phone number that matches the provided
   * number in either normalized format or with a leading '0'.
   *
   * @remarks
   * This function normalizes the input phone number to account for variations in formatting.
   * It checks for the existence of a user with the same phone number in two formats:
   * - Standard international format (e.g., 61412345678)
   * - International format with a leading '0' before the local number (e.g., 610412345678)
   *
   * If the provided phone number is not a valid international format, it falls back to checking
   * for an exact match using the `hasUserWithPhone` function.
   *
   * @param phone - The phone number to check for user existence.
   * @param excludeUserId - (Optional) If provided, excludes the user with this ID from the search,
   * allowing for updates without false positives.
   *
   * @example
   * // Database contains: 610412345678
   * hasUserWithNormalizedPhone(61412345678); // returns: true
   *
   *  @example
   * // Database contains: 61412345678
   * hasUserWithNormalizedPhone(610412345678); // returns: true
   */
  const hasUserWithNormalizedPhone = async (phone: string, excludeUserId?: string) => {
    const phoneNumberParser = new PhoneNumberParser(phone);

    const { internationalNumber, internationalNumberWithLeadingZero, isValid } = phoneNumberParser;

    // If the phone number is not a valid international phone number, find user with exact match.
    if (!isValid || !internationalNumber || !internationalNumberWithLeadingZero) {
      return hasUserWithPhone(phone, excludeUserId);
    }

    // Check if the user exists with any of the two formats.
    return pool.exists(sql`
      select ${fields.primaryPhone}
      from ${table}
      where (${fields.primaryPhone}=${internationalNumber}
      or ${fields.primaryPhone}=${internationalNumberWithLeadingZero})
      ${conditionalSql(excludeUserId, (id) => sql`and ${fields.id}<>${id}`)}
    `);
  };

  const hasUserWithIdentity = async (target: string, userId: string, excludeUserId?: string) =>
    pool.exists(
      sql`
        select ${fields.id}
        from ${table}
        where ${fields.identities}::json#>>array[${target}, 'userId'] = ${userId}
        ${conditionalSql(excludeUserId, (id) => sql`and ${fields.id}<>${id}`)}
      `
    );

  /**
   * Build the `where` clause for finding users with the given conditions joined with `and`.
   *
   * @see {@link UserConditions} for more information about the conditions.
   */
  const buildUserConditions = ({ search, identity, relation, customData }: UserConditions) => {
    const hasSearch = search?.matches.length;
    const id = sql.identifier;
    const buildIdentityCondition = () => {
      if (!identity) {
        return;
      }

      if (identity.type === 'social') {
        return sql`${fields.identities}::json#>>array[${identity.provider}, 'userId'] = ${identity.identityId}`;
      }

      return sql`exists (
        select 1
        from ${id([UserSsoIdentities.table])}
        where ${id([UserSsoIdentities.table, UserSsoIdentities.fields.issuer])} = ${
          identity.provider
        }
        and ${id([UserSsoIdentities.table, UserSsoIdentities.fields.identityId])} = ${
          identity.identityId
        }
        and ${id([UserSsoIdentities.table, UserSsoIdentities.fields.userId])} = ${id([
          Users.table,
          Users.fields.id,
        ])}
      )`;
    };

    const buildRelationCondition = () => {
      if (!relation) {
        return;
      }

      const { table, field, type, value } = relation;

      return sql`
        ${type === 'exists' ? sql`exists` : sql`not exists`} (
          select 1
          from ${id([table])}
          where ${id([table, field])} = ${value}
          and ${id([table, 'user_id'])} = ${id([Users.table, Users.fields.id])}
        )
      `;
    };

    const buildCustomDataCondition = () => {
      if (!customData || customData.length === 0) {
        return;
      }

      return sql`(${sql.join(
        customData.map((value) => sql`${fields.customData} @> ${value}::jsonb`),
        sql` or `
      )})`;
    };

    const conditions = conditionalArray(
      buildIdentityCondition(),
      buildRelationCondition(),
      hasSearch && sql`(${buildConditionsFromSearch(search, userSearchFields)})`,
      buildCustomDataCondition()
    );

    if (conditions.length === 0) {
      return sql``;
    }

    return sql`where ${sql.join(conditions, sql` and `)}`;
  };

  const countUsers = async (conditions: UserConditions) =>
    pool.one<{ count: number }>(sql`
      select count(*)
      from ${table}
      ${buildUserConditions(conditions)}
    `);

  const findUsers = async (limit: number, offset: number, conditions: UserConditions) =>
    pool.any<User>(
      sql`
        select ${sql.join(
          Object.values(fields).map((field) => sql`${table}.${field}`),
          sql`,`
        )}
        from ${table}
        ${buildUserConditions(conditions)}
        order by ${fields.createdAt} desc
        limit ${limit}
        offset ${offset}
      `
    );

  const findUsersByIds = async (userIds: string[]): Promise<readonly User[]> =>
    userIds.length > 0
      ? pool.any<User>(sql`
        select ${sql.join(Object.values(fields), sql`, `)}
        from ${table}
        where ${fields.id} in (${sql.join(userIds, sql`, `)})
      `)
      : [];

  const findUserByWebAuthnCredential = async (credentialId: string, rpId?: string) =>
    pool.maybeOne<User>(sql`
      select ${sql.join(
        Object.values(fields).map((field) => sql`${table}.${field}`),
        sql`,`
      )}
      from ${table}
      where ${fields.mfaVerifications}::jsonb @> ${sql.jsonb([
        {
          type: MfaFactor.WebAuthn,
          credentialId,
          ...cond(rpId && { rpId }),
        },
      ])}
      limit 1
    `);

  const updateUser = buildUpdateWhereWithPool(pool)(Users, true);

  const updateUserById = async (
    id: string,
    set: Partial<OmitAutoSetFields<CreateUser>>,
    jsonbMode: 'replace' | 'merge' = 'merge'
  ) => {
    if (set.primaryPhone) {
      validatePhoneNumber(set.primaryPhone);
    }

    const { mfaVerifications, ...rest } = set;
    const restSet = {
      ...rest,
      ...cond(
        rest.primaryPhone && {
          primaryPhone: new PhoneNumberParser(rest.primaryPhone).internationalNumber,
        }
      ),
    };

    if (!mfaVerifications) {
      return updateUser({ set: restSet, where: { id }, jsonbMode });
    }

    const hasRest = Object.values<unknown>(restSet).some((value) => value !== undefined);

    if (!hasRest) {
      return updateMfaVerificationsById(pool, id, mfaVerifications);
    }

    // The merge statement takes the row lock first, so the remaining fields land in the same
    // transaction without another writer interleaving.
    return pool.transaction(async (connection) => {
      await updateMfaVerificationsById(connection, id, mfaVerifications);

      return buildUpdateWhereWithPool(connection)(Users, true)({
        set: restSet,
        where: { id },
        jsonbMode,
      });
    });
  };

  /** Atomically rename one WebAuthn entry against the current row. */
  const updateUserWebAuthnMfaVerificationName = async (
    id: string,
    mfaVerificationId: string,
    name: string
  ) =>
    pool.maybeOne<User>(sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = ${mfaVerificationId} and item->>'type' = ${MfaFactor.WebAuthn}
              then item || jsonb_build_object('name', ${name}::text)
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = ${id}
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = ${mfaVerificationId}
            and item->>'type' = ${MfaFactor.WebAuthn}
        )
      returning *
    `);

  /** Atomically remove one MFA entry from the current row. */
  const deleteUserMfaVerificationById = async (id: string, mfaVerificationId: string) =>
    pool.maybeOne<User>(sql`
      update ${table}
      set ${fields.mfaVerifications} = coalesce(
        (
          select jsonb_agg(item order by ordinal)
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
          where item->>'id' is distinct from ${mfaVerificationId}
        ),
        '[]'::jsonb
      )
      where ${fields.id} = ${id}
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = ${mfaVerificationId}
        )
      returning *
    `);

  /**
   * Atomically refresh WebAuthn assertion metadata and advance its signature counter.
   *
   * A positive counter is written only while the stored counter is lower. Counterless
   * authenticators report zero, so they refresh the metadata without moving the counter backward.
   */
  const updateUserWebAuthnMfaVerification = async (
    id: string,
    mfaVerificationId: string,
    rpId: string,
    newCounter?: number,
    lastUsedAt = new Date().toISOString()
  ) => {
    const counter = newCounter !== undefined && newCounter > 0 ? newCounter : undefined;

    return pool.maybeOne<User>(sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = ${mfaVerificationId} and item->>'type' = ${MfaFactor.WebAuthn}
              then item || jsonb_build_object(
                'rpId', coalesce(item->>'rpId', ${rpId}),
                'lastUsedAt', ${lastUsedAt}::text,
                'counter', coalesce(${counter ?? null}::bigint, (item->>'counter')::bigint)
              )
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = ${id}
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = ${mfaVerificationId}
            and item->>'type' = ${MfaFactor.WebAuthn}
            ${conditionalSql(
              counter,
              (value) => sql`
                  and case
                    when jsonb_typeof(item->'counter') = 'number'
                      then (item->>'counter')::bigint < ${value}::bigint
                    else false
                  end
                `
            )}
        )
      returning *
    `);
  };

  const updateUserTotpMfaVerificationLastUsed = async (
    id: string,
    mfaVerificationId: string,
    usedTimeStep: number,
    lastUsedAt = new Date().toISOString()
  ) =>
    pool.maybeOne<User>(sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = ${mfaVerificationId} and item->>'type' = ${MfaFactor.TOTP}
              then item || jsonb_build_object(
                'lastUsedAt', ${lastUsedAt}::text,
                'lastUsedTimeStep', ${usedTimeStep}::integer
              )
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = ${id}
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = ${mfaVerificationId}
            and item->>'type' = ${MfaFactor.TOTP}
            and (
              not (item ? 'lastUsedTimeStep')
              or case
                when jsonb_typeof(item->'lastUsedTimeStep') = 'number'
                  then (item->>'lastUsedTimeStep')::integer < ${usedTimeStep}::integer
                else false
              end
            )
        )
      returning *
    `);

  /**
   * Atomically mark one backup code as used.
   *
   * The `exists` predicate and the write are one statement, so PostgreSQL re-evaluates the
   * predicate against the committed row when a concurrent transaction already touched it: the
   * second consumer matches zero rows instead of overwriting the first one's `usedAt` or
   * resurrecting an earlier-used code through a stale read-modify-write.
   */
  const consumeUserBackupCode = async (
    id: string,
    mfaVerificationId: string,
    code: string,
    usedAt = new Date().toISOString()
  ) =>
    pool.maybeOne<User>(sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = ${mfaVerificationId} and item->>'type' = ${MfaFactor.BackupCode}
              then jsonb_set(
                item,
                '{codes}',
                coalesce(
                  (
                    select jsonb_agg(
                      case
                        when code_item->>'code' = ${code}
                          and coalesce(code_item->>'usedAt', '') = ''
                          then code_item || jsonb_build_object('usedAt', ${usedAt}::text)
                        else code_item
                      end
                      order by code_ordinal
                    )
                    from jsonb_array_elements(
                      case
                        when jsonb_typeof(item->'codes') = 'array' then item->'codes'
                        else '[]'::jsonb
                      end
                    ) with ordinality as record_code(code_item, code_ordinal)
                  ),
                  '[]'::jsonb
                )
              )
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = ${id}
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item),
            jsonb_array_elements(
              case
                when jsonb_typeof(item->'codes') = 'array' then item->'codes'
                else '[]'::jsonb
              end
            ) as record_code(code_item)
          where item->>'id' = ${mfaVerificationId}
            and item->>'type' = ${MfaFactor.BackupCode}
            and code_item->>'code' = ${code}
            and coalesce(code_item->>'usedAt', '') = ''
        )
      returning *
    `);

  const insertUserQuery = buildInsertIntoWithPool(pool)(Users, {
    returning: true,
  });

  const insertUser = async (data: OmitAutoSetFields<CreateUser>) => {
    if (data.primaryPhone) {
      validatePhoneNumber(data.primaryPhone);
    }

    return insertUserQuery({
      ...data,
      ...cond(
        data.primaryPhone && {
          primaryPhone: new PhoneNumberParser(data.primaryPhone).internationalNumber,
        }
      ),
    });
  };

  const deleteUserById = async (id: string) => {
    const { rowCount } = await pool.query(sql`
      delete from ${table}
      where ${fields.id}=${id}
    `);

    if (rowCount < 1) {
      throw new DeletionError(Users.table, id);
    }
  };

  const deleteUserIdentity = async (userId: string, target: string) =>
    pool.one<User>(sql`
      update ${table}
      set ${fields.identities}=${fields.identities}::jsonb-${target}
      where ${fields.id}=${userId}
      returning *
    `);

  const hasActiveUsers = async () =>
    pool.exists(sql`
      select ${fields.id}
      from ${table}
      where ${fields.isSuspended} = false
      limit 1
    `);

  const getDailyNewUserCountsByTimeInterval = async (
    startTimeExclusive: number,
    endTimeInclusive: number
  ) =>
    pool.any<{ date: string; count: number }>(sql`
      select date(${fields.createdAt}), count(*)
      from ${table}
      where ${fields.createdAt} > to_timestamp(${startTimeExclusive}::double precision / 1000)
      and ${fields.createdAt} <= to_timestamp(${endTimeInclusive}::double precision / 1000)
      group by date(${fields.createdAt})
    `);

  return {
    findUserByUsername,
    findUserByEmail,
    findUserByPhone,
    findUserByNormalizedPhone,
    findUserById,
    findUserStatusById,
    findUserByWebAuthnCredential,
    findUserByIdentity,
    hasUser,
    findUsernameCaseConflicts,
    countUsernameCaseConflicts,
    hasUserWithId,
    hasUserWithEmail,
    hasUserWithPhone,
    hasUserWithNormalizedPhone,
    hasUserWithIdentity,
    countUsers,
    findUsers,
    findUsersByIds,
    updateUserById,
    updateUserWebAuthnMfaVerificationName,
    deleteUserMfaVerificationById,
    updateUserWebAuthnMfaVerification,
    updateUserTotpMfaVerificationLastUsed,
    consumeUserBackupCode,
    insertUser,
    deleteUserById,
    deleteUserIdentity,
    hasActiveUsers,
    getDailyNewUserCountsByTimeInterval,
  };
};
/* eslint-enable max-lines */
