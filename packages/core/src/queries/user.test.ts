/* eslint-disable max-lines */
import { MfaFactor, Users } from '@logto/schemas';
import { createMockPool, createMockQueryResult, sql } from '@silverhand/slonik';

import { mockUser } from '#src/__mocks__/index.js';
import { DeletionError } from '#src/errors/SlonikError/index.js';
import { convertToIdentifiers } from '#src/utils/sql.js';
import type { QueryType } from '#src/utils/test-utils.js';
import { expectSqlAssert } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const normalize = (value: string) => value.replaceAll(/\s+/g, ' ').trim();

const mockQuery: jest.MockedFunction<QueryType> = jest.fn();

const pool = createMockPool({
  query: async (sql, values) => {
    return mockQuery(sql, values);
  },
});

const { createUserQueries } = await import('./user.js');
const {
  findUserByUsername,
  findUserByEmail,
  findUserByPhone,
  findUserByIdentity,
  findUserByWebAuthnCredential,
  hasUser,
  hasUserWithId,
  hasUserWithEmail,
  hasUserWithIdentity,
  hasUserWithPhone,
  updateUserById,
  updateUserWebAuthnMfaVerificationName,
  deleteUserMfaVerificationById,
  updateUserWebAuthnMfaVerification,
  updateUserTotpMfaVerificationLastUsed,
  consumeUserBackupCode,
  deleteUserById,
  deleteUserIdentity,
  countUsers,
} = createUserQueries(pool);

describe('user query', () => {
  const { table, fields } = convertToIdentifiers(Users);
  const databaseValue = {
    ...mockUser,
    profile: JSON.stringify({}),
    identities: JSON.stringify(mockUser.identities),
    customData: JSON.stringify(mockUser.customData),
    logtoConfig: JSON.stringify(mockUser.logtoConfig),
    mfaVerifications: JSON.stringify(mockUser.mfaVerifications),
  };

  it('findUserByUsername', async () => {
    const expectSql = sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.username}=$1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.username]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByUsername(mockUser.username!, true)).resolves.toEqual(databaseValue);
  });

  it('findUserByUsername (case insensitive)', async () => {
    const expectSql = sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.usernameLower}=lower($1)
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.username]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByUsername(mockUser.username!, false)).resolves.toEqual(databaseValue);
  });

  it('findUserByEmail', async () => {
    const expectSql = sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.primaryEmailLower}=lower($1)
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.primaryEmail]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByEmail(mockUser.primaryEmail!)).resolves.toEqual(databaseValue);
  });

  it('findUserByPhone', async () => {
    const expectSql = sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.primaryPhone}=$1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.primaryPhone]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByPhone(mockUser.primaryPhone!)).resolves.toEqual(databaseValue);
  });

  it('findUserByIdentity', async () => {
    const target = String.raw`a'b"c\d`;

    const expectSql = sql`
      select ${sql.join(Object.values(fields), sql`,`)}
      from ${table}
      where ${fields.identities}::json#>>array[$1, 'userId'] = $2
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([target, mockUser.id]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByIdentity(target, mockUser.id)).resolves.toEqual(databaseValue);
  });

  it('findUserByWebAuthnCredential', async () => {
    const credentialId = 'credential-id';

    const expectSql = sql`
      select ${sql.join(
        Object.values(fields).map((field) => sql`${table}.${field}`),
        sql`,`
      )}
      from ${table}
      where ${fields.mfaVerifications}::jsonb @> ${sql.jsonb([
        {
          type: MfaFactor.WebAuthn,
          credentialId,
        },
      ])}
      limit 1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        JSON.stringify([
          {
            type: MfaFactor.WebAuthn,
            credentialId,
          },
        ]),
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByWebAuthnCredential(credentialId)).resolves.toEqual(databaseValue);
  });

  it('findUserByWebAuthnCredential (with rpId)', async () => {
    const credentialId = 'credential-id';
    const rpId = 'example.com';

    const expectSql = sql`
      select ${sql.join(
        Object.values(fields).map((field) => sql`${table}.${field}`),
        sql`,`
      )}
      from ${table}
      where ${fields.mfaVerifications}::jsonb @> ${sql.jsonb([
        {
          type: MfaFactor.WebAuthn,
          credentialId,
          rpId,
        },
      ])}
      limit 1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        JSON.stringify([
          {
            type: MfaFactor.WebAuthn,
            credentialId,
            rpId,
          },
        ]),
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(findUserByWebAuthnCredential(credentialId, rpId)).resolves.toEqual(databaseValue);
  });

  it('hasUser', async () => {
    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.id}
        from ${table}
        where ${fields.username}=$1
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.username]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUser(mockUser.username!, true)).resolves.toEqual(true);
  });

  it('hasUser (case insensitive)', async () => {
    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.id}
        from ${table}
        where ${fields.usernameLower}=lower($1)
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.username]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUser(mockUser.username!, false)).resolves.toEqual(true);
  });

  it('hasUserWithId', async () => {
    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.id}
        from ${table}
        where ${fields.id}=$1
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.id]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUserWithId(mockUser.id)).resolves.toEqual(true);
  });

  it('hasUserWithEmail', async () => {
    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.primaryEmail}
        from ${table}
        where ${fields.primaryEmailLower}=lower($1)
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.primaryEmail]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUserWithEmail(mockUser.primaryEmail!)).resolves.toEqual(true);
  });

  it('hasUserWithPhone', async () => {
    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.primaryPhone}
        from ${table}
        where ${fields.primaryPhone}=$1
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mockUser.primaryPhone]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUserWithPhone(mockUser.primaryPhone!)).resolves.toEqual(true);
  });

  it('hasUserWithIdentity', async () => {
    const target = String.raw`a'b"c\d`;

    const expectSql = sql`
      SELECT EXISTS(
        select ${fields.id}
        from ${table}
        where ${fields.identities}::json#>>array[$1, 'userId'] = $2
      )
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([target, mockUser.id]);

      return createMockQueryResult([{ exists: true }]);
    });

    await expect(hasUserWithIdentity(target, mockUser.id)).resolves.toEqual(true);
  });

  it('updateUserById', async () => {
    const username = 'Joe';
    const id = 'foo';
    const expectSql = sql`
      update ${table}
      set ${fields.username}=$1
      where ${fields.id}=$2
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([username, id]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(updateUserById(id, { username })).resolves.toEqual(databaseValue);
  });

  describe('updateUserById preserves monotonic MFA state', () => {
    const mfaVerifications = [
      {
        id: 'webauthn-id',
        type: MfaFactor.WebAuthn as const,
        createdAt: '2024-01-01T00:00:00.000Z',
        credentialId: 'credential-id',
        publicKey: 'public-key',
        counter: 5,
        agent: 'agent',
        name: 'renamed',
      },
      {
        id: 'backup-code-id',
        type: MfaFactor.BackupCode as const,
        createdAt: '2024-01-01T00:00:00.000Z',
        codes: [{ code: '0123456789' }],
      },
    ];

    it('merges a full array against the current row in one statement', async () => {
      const id = 'foo';
      mockQuery.mockClear();

      mockQuery.mockImplementationOnce(async (sql, values) => {
        const query = normalize(sql);
        expect(query).toMatch(/^update "users" set "mfa_verifications" = \(/);
        // Matching entries are joined from the row being updated, not from the caller's read.
        expect(query).toContain(
          `from jsonb_array_elements(coalesce("mfa_verifications"::jsonb, '[]'::jsonb)) as current_mfa(stored_item)`
        );
        expect(query).toContain(
          `where stored_item->>'id' = incoming.item->>'id' and stored_item->>'type' = incoming.item->>'type'`
        );
        // A higher stored WebAuthn counter wins over the incoming one.
        expect(query).toContain(
          `or (existing.item->>'counter')::numeric > (incoming.item->>'counter')::numeric ) then incoming.item || jsonb_build_object('counter', existing.item->'counter')`
        );
        // A higher stored TOTP time step wins over the incoming one.
        expect(query).toContain(
          `then incoming.item || jsonb_build_object( 'lastUsedTimeStep', existing.item->'lastUsedTimeStep' )`
        );
        // A consumed backup code keeps its stored usedAt.
        expect(query).toContain(
          `where stored_code->>'code' = code_item->>'code' and coalesce(stored_code->>'usedAt', '') <> ''`
        );
        expect(query).toMatch(/where "id" = \$\d+ returning \*$/);
        expect(values).toEqual([
          MfaFactor.WebAuthn,
          MfaFactor.TOTP,
          MfaFactor.BackupCode,
          JSON.stringify(mfaVerifications),
          id,
        ]);

        return createMockQueryResult([databaseValue]);
      });

      await expect(updateUserById(id, { mfaVerifications })).resolves.toEqual(databaseValue);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('writes other fields in the same transaction after the merge', async () => {
      const id = 'foo';
      const logtoConfig = { mfa: { enabled: true } };
      mockQuery.mockClear();
      mockQuery.mockImplementation(async () => createMockQueryResult([databaseValue]));

      await expect(updateUserById(id, { mfaVerifications, logtoConfig })).resolves.toEqual(
        databaseValue
      );

      const statements = mockQuery.mock.calls.map(([sql]) => normalize(sql));

      const mergeIndex = statements.findIndex((statement) =>
        statement.startsWith('update "users" set "mfa_verifications" = (')
      );
      const restIndex = statements.findIndex((statement) =>
        statement.startsWith('update "users" set "logto_config"')
      );
      expect(mergeIndex).toBeGreaterThanOrEqual(0);
      expect(restIndex).toBeGreaterThan(mergeIndex);
      expect(statements.some((statement) => statement.includes('"mfa_verifications"=$'))).toBe(
        false
      );

      mockQuery.mockReset();
    });

    it('throws when the user does not exist', async () => {
      mockQuery.mockImplementationOnce(async () => createMockQueryResult([]));

      await expect(updateUserById('missing', { mfaVerifications })).rejects.toThrow();
    });
  });

  it('updateUserWebAuthnMfaVerificationName renames in place', async () => {
    const id = 'foo';
    const mfaVerificationId = 'webauthn-id';
    const name = 'new-name';
    const expectSql = sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = $1 and item->>'type' = $2
              then item || jsonb_build_object('name', $3::text)
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = $4
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = $5
            and item->>'type' = $6
        )
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        mfaVerificationId,
        MfaFactor.WebAuthn,
        name,
        id,
        mfaVerificationId,
        MfaFactor.WebAuthn,
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(
      updateUserWebAuthnMfaVerificationName(id, mfaVerificationId, name)
    ).resolves.toEqual(databaseValue);
  });

  it('deleteUserMfaVerificationById removes one entry in place', async () => {
    const id = 'foo';
    const mfaVerificationId = 'totp-id';
    const expectSql = sql`
      update ${table}
      set ${fields.mfaVerifications} = coalesce(
        (
          select jsonb_agg(item order by ordinal)
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
          where item->>'id' is distinct from $1
        ),
        '[]'::jsonb
      )
      where ${fields.id} = $2
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = $3
        )
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([mfaVerificationId, id, mfaVerificationId]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(deleteUserMfaVerificationById(id, mfaVerificationId)).resolves.toEqual(
      databaseValue
    );
  });

  it('updateUserWebAuthnMfaVerification advances the counter only from a lower stored value', async () => {
    const id = 'foo';
    const mfaVerificationId = 'webauthn-id';
    const rpId = 'example.com';
    const newCounter = 3_000_000_000;
    const lastUsedAt = '2024-01-01T00:00:00.000Z';
    const expectSql = sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = $1 and item->>'type' = $2
              then item || jsonb_build_object(
                'rpId', coalesce(item->>'rpId', $3),
                'lastUsedAt', $4::text,
                'counter', coalesce($5::bigint, (item->>'counter')::bigint)
              )
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = $6
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = $7
            and item->>'type' = $8
            and case
              when jsonb_typeof(item->'counter') = 'number'
                then (item->>'counter')::bigint < $9::bigint
              else false
            end
        )
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        mfaVerificationId,
        MfaFactor.WebAuthn,
        rpId,
        lastUsedAt,
        newCounter,
        id,
        mfaVerificationId,
        MfaFactor.WebAuthn,
        newCounter,
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(
      updateUserWebAuthnMfaVerification(id, mfaVerificationId, rpId, newCounter, lastUsedAt)
    ).resolves.toEqual(databaseValue);
  });

  it.each([undefined, 0])(
    'updateUserWebAuthnMfaVerification refreshes counterless metadata without a counter guard (%s)',
    async (newCounter) => {
      const id = 'foo';
      const mfaVerificationId = 'webauthn-id';
      const rpId = 'example.com';
      const lastUsedAt = '2024-01-01T00:00:00.000Z';
      const expectSql = sql`
        update ${table}
        set ${fields.mfaVerifications} = (
          select jsonb_agg(
            case
              when item->>'id' = $1 and item->>'type' = $2
                then item || jsonb_build_object(
                  'rpId', coalesce(item->>'rpId', $3),
                  'lastUsedAt', $4::text,
                  'counter', coalesce($5::bigint, (item->>'counter')::bigint)
                )
              else item
            end
            order by ordinal
          )
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
        )
        where ${fields.id} = $6
          and exists (
            select 1
            from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
            where item->>'id' = $7
              and item->>'type' = $8
          )
        returning *
      `;

      mockQuery.mockImplementationOnce(async (sql, values) => {
        expectSqlAssert(sql, expectSql.sql);
        expect(values).toEqual([
          mfaVerificationId,
          MfaFactor.WebAuthn,
          rpId,
          lastUsedAt,
          null,
          id,
          mfaVerificationId,
          MfaFactor.WebAuthn,
        ]);

        return createMockQueryResult([databaseValue]);
      });

      await expect(
        updateUserWebAuthnMfaVerification(id, mfaVerificationId, rpId, newCounter, lastUsedAt)
      ).resolves.toEqual(databaseValue);
    }
  );

  it('updateUserTotpMfaVerificationLastUsed', async () => {
    const id = 'foo';
    const mfaVerificationId = 'totp-id';
    const usedTimeStep = 100;
    const lastUsedAt = '2024-01-01T00:00:00.000Z';
    const expectSql = sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = $1 and item->>'type' = $2
              then item || jsonb_build_object(
                'lastUsedAt', $3::text,
                'lastUsedTimeStep', $4::integer
              )
            else item
          end
          order by ordinal
        )
        from jsonb_array_elements(${fields.mfaVerifications}::jsonb) with ordinality as mfa(item, ordinal)
      )
      where ${fields.id} = $5
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item)
          where item->>'id' = $6
            and item->>'type' = $7
            and (
              not (item ? 'lastUsedTimeStep')
              or case
                when jsonb_typeof(item->'lastUsedTimeStep') = 'number'
                  then (item->>'lastUsedTimeStep')::integer < $8::integer
                else false
              end
            )
        )
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        mfaVerificationId,
        MfaFactor.TOTP,
        lastUsedAt,
        usedTimeStep,
        id,
        mfaVerificationId,
        MfaFactor.TOTP,
        usedTimeStep,
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(
      updateUserTotpMfaVerificationLastUsed(id, mfaVerificationId, usedTimeStep, lastUsedAt)
    ).resolves.toEqual(databaseValue);
  });

  it('consumeUserBackupCode', async () => {
    const id = 'foo';
    const mfaVerificationId = 'backup-code-id';
    const code = '0123456789';
    const usedAt = '2024-01-01T00:00:00.000Z';
    const expectSql = sql`
      update ${table}
      set ${fields.mfaVerifications} = (
        select jsonb_agg(
          case
            when item->>'id' = $1 and item->>'type' = $2
              then jsonb_set(
                item,
                '{codes}',
                coalesce(
                  (
                    select jsonb_agg(
                      case
                        when code_item->>'code' = $3
                          and coalesce(code_item->>'usedAt', '') = ''
                          then code_item || jsonb_build_object('usedAt', $4::text)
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
      where ${fields.id} = $5
        and exists (
          select 1
          from jsonb_array_elements(${fields.mfaVerifications}::jsonb) as mfa(item),
            jsonb_array_elements(
              case
                when jsonb_typeof(item->'codes') = 'array' then item->'codes'
                else '[]'::jsonb
              end
            ) as record_code(code_item)
          where item->>'id' = $6
            and item->>'type' = $7
            and code_item->>'code' = $8
            and coalesce(code_item->>'usedAt', '') = ''
        )
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([
        mfaVerificationId,
        MfaFactor.BackupCode,
        code,
        usedAt,
        id,
        mfaVerificationId,
        MfaFactor.BackupCode,
        code,
      ]);

      return createMockQueryResult([databaseValue]);
    });

    await expect(consumeUserBackupCode(id, mfaVerificationId, code, usedAt)).resolves.toEqual(
      databaseValue
    );
  });

  it('deleteUserById', async () => {
    const id = 'foo';
    const expectSql = sql`
      delete from ${table}
      where ${fields.id}=$1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([id]);

      return createMockQueryResult([databaseValue]);
    });

    await deleteUserById(id);
  });

  it('deleteUserById should throw with zero response', async () => {
    const id = 'foo';
    const expectSql = sql`
      delete from ${table}
      where ${fields.id}=$1
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([id]);

      return createMockQueryResult([]);
    });

    await expect(deleteUserById(id)).rejects.toMatchError(new DeletionError(Users.table, id));
  });

  it('deleteUserIdentity', async () => {
    const userId = 'foo';
    const target = 'connector1';

    const { connector1, ...restIdentities } = mockUser.identities;
    const finalDbvalue = {
      ...mockUser,
      profile: JSON.stringify({}),
      identities: JSON.stringify(restIdentities),
      customData: JSON.stringify(mockUser.customData),
      logtoConfig: JSON.stringify(mockUser.logtoConfig),
      mfaVerifications: JSON.stringify(mockUser.mfaVerifications),
    };

    const expectSql = sql`
      update ${table}
      set ${fields.identities}=${fields.identities}::jsonb-$1
      where ${fields.id}=$2
      returning *
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual([target, mockUser.id]);

      return createMockQueryResult([finalDbvalue]);
    });

    await expect(deleteUserIdentity(userId, target)).resolves.toEqual(finalDbvalue);
  });

  it('countUsers with custom data conditions', async () => {
    const customData = ['{"qq":114514}', '{"qq":9007199254740993}'];
    const expectSql = sql`
      select count(*)
      from ${table}
      where (${fields.customData} @> $1::jsonb or ${fields.customData} @> $2::jsonb)
    `;

    mockQuery.mockImplementationOnce(async (sql, values) => {
      expectSqlAssert(sql, expectSql.sql);
      expect(values).toEqual(customData);

      return createMockQueryResult([{ count: 1 }]);
    });

    await expect(countUsers({ customData })).resolves.toEqual({ count: 1 });
  });
});
/* eslint-enable max-lines */
