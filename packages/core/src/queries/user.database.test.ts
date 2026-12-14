/**
 * Concurrency tests for MFA array writes against a real Postgres database. They run only when
 * `USER_MFA_TEST_DB_URL` points to a disposable database; they create and drop their own
 * `users` table in a dedicated schema.
 */
import { MfaFactor, type MfaVerifications } from '@logto/schemas';
import { createInterceptorsPreset, createPool, sql, type DatabasePool } from '@silverhand/slonik';

import { createUserQueries } from './user.js';

const databaseUrl = process.env.USER_MFA_TEST_DB_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const schema = 'user_mfa_concurrency_test';
const userId = 'mfa-user';
const createdAt = '2024-01-01T00:00:00.000Z';

const webAuthn = {
  id: 'webauthn-id',
  type: MfaFactor.WebAuthn,
  createdAt,
  credentialId: 'credential-id',
  publicKey: 'public-key',
  counter: 5,
  agent: 'agent',
  rpId: 'example.com',
} satisfies MfaVerifications[number];

const totp = {
  id: 'totp-id',
  type: MfaFactor.TOTP,
  createdAt,
  key: 'secret',
} satisfies MfaVerifications[number];

const backupCode = {
  id: 'backup-id',
  type: MfaFactor.BackupCode,
  createdAt,
  codes: [{ code: 'deadbeef' }, { code: 'cafebabe' }],
} satisfies MfaVerifications[number];

describeWithDatabase('user MFA writes against Postgres', () => {
  // eslint-disable-next-line @silverhand/fp/no-let
  let pool: DatabasePool;
  // eslint-disable-next-line @silverhand/fp/no-let
  let lockingPool: DatabasePool;

  const queries = () => createUserQueries(pool);

  const readMfa = async () =>
    pool.oneFirst<MfaVerifications>(sql`select mfa_verifications from users where id = ${userId}`);

  const seed = async (mfaVerifications: MfaVerifications) => {
    await pool.query(sql`delete from users`);
    await pool.query(sql`
      insert into users (id, mfa_verifications)
      values (${userId}, ${JSON.stringify(mfaVerifications)}::jsonb)
    `);
  };

  beforeAll(async () => {
    const options = {
      interceptors: createInterceptorsPreset(),
      connectionTimeout: 10_000,
    };
    const searchPath = `?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    const admin = await createPool(databaseUrl!, options);
    await admin.query(sql`drop schema if exists ${sql.identifier([schema])} cascade`);
    await admin.query(sql`create schema ${sql.identifier([schema])}`);
    await admin.query(sql`
      create table ${sql.identifier([schema, 'users'])} (
        tenant_id varchar(64) not null default 'default',
        id varchar(128) primary key,
        username varchar(128),
        primary_email varchar(128),
        primary_phone varchar(128),
        name varchar(128),
        logto_config jsonb not null default '{}'::jsonb,
        custom_data jsonb not null default '{}'::jsonb,
        mfa_verifications jsonb not null default '[]'::jsonb,
        updated_at timestamptz not null default now()
      )
    `);
    await admin.end();

    // eslint-disable-next-line @silverhand/fp/no-mutation
    pool = await createPool(`${databaseUrl!}${searchPath}`, options);
    // eslint-disable-next-line @silverhand/fp/no-mutation
    lockingPool = await createPool(`${databaseUrl!}${searchPath}`, options);
  });

  afterAll(async () => {
    await pool.query(sql`drop schema if exists ${sql.identifier([schema])} cascade`);
    await pool.end();
    await lockingPool.end();
  });

  it('a stale rename-style full array cannot roll back a WebAuthn counter', async () => {
    await seed([webAuthn, totp]);
    // Built from a read taken before the assertion below advanced the counter.
    const staleArray = [{ ...webAuthn, name: 'Laptop' }, totp];

    await queries().updateUserWebAuthnMfaVerification(userId, webAuthn.id, webAuthn.rpId, 6);
    await queries().updateUserById(userId, { mfaVerifications: staleArray });

    await expect(readMfa()).resolves.toEqual([
      expect.objectContaining({ id: webAuthn.id, counter: 6, name: 'Laptop' }),
      expect.objectContaining({ id: totp.id }),
    ]);
  });

  it('a stale append keeps the newer counter, adds the factor and writes the other fields', async () => {
    await seed([webAuthn]);
    const newTotp = { ...totp, id: 'new-totp' };

    await queries().updateUserWebAuthnMfaVerification(userId, webAuthn.id, webAuthn.rpId, 9);
    await queries().updateUserById(userId, {
      mfaVerifications: [webAuthn, newTotp],
      logtoConfig: { mfa: { enabled: true } },
    });

    await expect(readMfa()).resolves.toEqual([
      expect.objectContaining({ id: webAuthn.id, counter: 9 }),
      expect.objectContaining({ id: 'new-totp' }),
    ]);
    await expect(
      pool.oneFirst(sql`select logto_config from users where id = ${userId}`)
    ).resolves.toEqual({ mfa: { enabled: true } });
  });

  it('interleaved under a row lock: the stale writer waits and still keeps the newer counter', async () => {
    await seed([webAuthn, totp]);
    const staleArray = [{ ...webAuthn, name: 'Phone' }, totp];

    // eslint-disable-next-line @silverhand/fp/no-let
    let staleWrite: Promise<unknown> | undefined;
    await lockingPool.transaction(async (connection) => {
      // The authentication update holds the row lock; the stale full-array write blocks on it.
      await createUserQueries(connection).updateUserWebAuthnMfaVerification(
        userId,
        webAuthn.id,
        webAuthn.rpId,
        12
      );
      // eslint-disable-next-line @silverhand/fp/no-mutation
      staleWrite = queries().updateUserById(userId, { mfaVerifications: staleArray });
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
    });
    await staleWrite;

    const stored = await readMfa();
    expect(stored[0]).toEqual(expect.objectContaining({ counter: 12, name: 'Phone' }));
  });

  it('auth vs atomic rename and delete keep the newer counter', async () => {
    await seed([webAuthn, totp]);

    await Promise.all([
      queries().updateUserWebAuthnMfaVerification(userId, webAuthn.id, webAuthn.rpId, 20),
      queries().updateUserWebAuthnMfaVerificationName(userId, webAuthn.id, 'Key'),
      queries().deleteUserMfaVerificationById(userId, totp.id),
    ]);

    const stored = await readMfa();
    expect(stored).toEqual([
      expect.objectContaining({ id: webAuthn.id, counter: 20, name: 'Key' }),
    ]);
  });

  it('a consumed backup code cannot be resurrected by a stale full-array write', async () => {
    await seed([totp, backupCode]);
    const staleArray = [{ ...totp, lastUsedTimeStep: 1 }, backupCode];

    // eslint-disable-next-line @silverhand/fp/no-let
    let staleWrite: Promise<unknown> | undefined;
    await lockingPool.transaction(async (connection) => {
      const consumed = await createUserQueries(connection).consumeUserBackupCode(
        userId,
        backupCode.id,
        'deadbeef',
        '2024-02-02T00:00:00.000Z'
      );
      expect(consumed).not.toBeNull();
      // eslint-disable-next-line @silverhand/fp/no-mutation
      staleWrite = queries().updateUserById(userId, { mfaVerifications: staleArray });
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
    });
    await staleWrite;

    const stored = await readMfa();
    expect(stored[1]).toEqual(
      expect.objectContaining({
        codes: [{ code: 'deadbeef', usedAt: '2024-02-02T00:00:00.000Z' }, { code: 'cafebabe' }],
      })
    );
    await expect(
      queries().consumeUserBackupCode(userId, backupCode.id, 'deadbeef')
    ).resolves.toBeNull();
  });

  it('a stale full-array write cannot roll back the TOTP replay step', async () => {
    await seed([{ ...totp, lastUsedTimeStep: 100 }]);

    await queries().updateUserById(userId, {
      mfaVerifications: [{ ...totp, lastUsedTimeStep: 50 }],
    });
    await queries().updateUserById(userId, { mfaVerifications: [totp] });

    const stored = await readMfa();
    expect(stored).toEqual([expect.objectContaining({ lastUsedTimeStep: 100 })]);
  });

  it('a replaced backup-code factor with a new id starts fresh', async () => {
    await seed([totp, { ...backupCode, codes: [{ code: 'deadbeef', usedAt: createdAt }] }]);

    await queries().updateUserById(userId, {
      mfaVerifications: [totp, { ...backupCode, id: 'backup-new', codes: [{ code: 'deadbeef' }] }],
    });

    const stored = await readMfa();
    expect(stored[1]).toEqual(
      expect.objectContaining({ id: 'backup-new', codes: [{ code: 'deadbeef' }] })
    );
  });

  it('many concurrent stale writers never lower the counter or clear usedAt', async () => {
    await seed([webAuthn, backupCode]);
    const staleArray = [{ ...webAuthn, name: 'stale' }, backupCode];

    await Promise.all([
      ...Array.from({ length: 10 }, async () =>
        queries().updateUserById(userId, { mfaVerifications: staleArray })
      ),
      ...Array.from({ length: 10 }, async (_, index) =>
        queries().updateUserWebAuthnMfaVerification(userId, webAuthn.id, webAuthn.rpId, 100 + index)
      ),
      queries().consumeUserBackupCode(userId, backupCode.id, 'cafebabe', createdAt),
      ...Array.from({ length: 10 }, async () =>
        queries().updateUserById(userId, { mfaVerifications: staleArray })
      ),
    ]);

    const stored = await readMfa();
    expect(stored[0]).toEqual(expect.objectContaining({ counter: 109 }));
    expect(stored[1]).toEqual(
      expect.objectContaining({
        codes: [{ code: 'deadbeef' }, { code: 'cafebabe', usedAt: createdAt }],
      })
    );
  });
});
