import { createMockPool, createMockQueryResult } from '@silverhand/slonik';

import type { QueryType } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const mockQuery: jest.MockedFunction<QueryType> = jest.fn();

const pool = createMockPool({
  query: async (sql, values) => mockQuery(sql, values),
});

const { revokeUserSessionsAndGrants } = await import('./revoke-user.js');

const userId = 'user-id';
const keepSessionUid = 'keep-uid';

type Statement = {
  sql: string;
  values: readonly unknown[];
};

/** Read the statements issued so far from the mock's own call log. */
const readStatements = (): Statement[] =>
  mockQuery.mock.calls.map(([sql, values]) => ({ sql, values }));

const isOidcDelete = ({ sql }: Statement) =>
  sql.includes('"oidc_model_instances"') && sql.trim().startsWith('delete');
const hasModel = (statement: Statement, modelName: string) =>
  isOidcDelete(statement) && statement.values[0] === modelName;
const findIndex = (statements: Statement[], predicate: (statement: Statement) => boolean) =>
  statements.findIndex((statement) => predicate(statement));
const find = (statements: Statement[], predicate: (statement: Statement) => boolean) =>
  statements.find((statement) => predicate(statement));

describe('revokeUserSessionsAndGrants', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async () => createMockQueryResult([]));
  });

  afterEach(() => {
    // `clearAllMocks` keeps persistent implementations; reset so a failed test cannot leak one.
    mockQuery.mockReset();
    jest.restoreAllMocks();
  });

  it('revokes every session, grant, token and trusted device of the user', async () => {
    await revokeUserSessionsAndGrants({ pool }, userId);

    const statements = readStatements();

    // Without a session to keep there is nothing to look up.
    expect(statements.some((statement) => statement.sql.trim().startsWith('select'))).toBe(false);

    for (const modelName of [
      'Session',
      'Grant',
      'AccessToken',
      'RefreshToken',
      'AuthorizationCode',
      'DeviceCode',
      'BackchannelAuthenticationRequest',
    ]) {
      const batch = statements.filter((statement) => hasModel(statement, modelName));
      expect(batch).toHaveLength(1);
      expect(batch[0]?.values).toEqual([modelName, userId, 2000]);
    }

    // Sessions are destroyed before the grants and tokens they authorize.
    expect(findIndex(statements, (statement) => hasModel(statement, 'Session'))).toBeLessThan(
      findIndex(statements, (statement) => hasModel(statement, 'RefreshToken'))
    );

    const sessionExtensionDelete = find(statements, (statement) =>
      statement.sql.includes('"oidc_session_extensions"')
    );
    expect(sessionExtensionDelete?.sql.trim().startsWith('delete')).toBe(true);
    expect(sessionExtensionDelete?.values).toEqual([userId]);

    const trustedDeviceDelete = find(statements, (statement) =>
      statement.sql.includes('"trusted_devices"')
    );
    expect(trustedDeviceDelete?.sql.trim().startsWith('delete')).toBe(true);
    expect(trustedDeviceDelete?.values).toEqual([userId]);
  });

  it('keeps the given session together with its grants and tokens', async () => {
    // @ts-expect-error - a select only needs its rows
    mockQuery.mockImplementationOnce(async () => ({
      rowCount: 1,
      rows: [
        {
          payload: {
            uid: keepSessionUid,
            accountId: userId,
            authorizations: {
              'app-1': { grantId: 'grant-1' },
              'app-2': { grantId: 'grant-2' },
              'app-3': {},
            },
          },
        },
      ],
    }));

    await revokeUserSessionsAndGrants({ pool }, userId, { keepSessionUid });

    const statements = readStatements();

    const sessionDelete = find(statements, (statement) => hasModel(statement, 'Session'));
    expect(sessionDelete?.sql).toContain('is distinct from');
    expect(sessionDelete?.values).toEqual(['Session', userId, keepSessionUid, 2000]);

    for (const modelName of ['Grant', 'RefreshToken', 'AccessToken']) {
      const deleteStatement = find(statements, (statement) => hasModel(statement, modelName));
      expect(deleteStatement?.values.join(' ')).toContain('grant-1');
      expect(deleteStatement?.values.join(' ')).toContain('grant-2');
    }

    // Tokens that are not bound to a grant are still revoked when a session is kept.
    expect(find(statements, (statement) => hasModel(statement, 'RefreshToken'))?.sql).toContain(
      'is null or'
    );

    const sessionExtensionDelete = find(statements, (statement) =>
      statement.sql.includes('"oidc_session_extensions"')
    );
    expect(sessionExtensionDelete?.values).toEqual([userId, keepSessionUid]);

    // Trusted devices are always revoked, a kept session does not keep them trusted.
    const trustedDeviceDelete = find(statements, (statement) =>
      statement.sql.includes('"trusted_devices"')
    );
    expect(trustedDeviceDelete?.values).toEqual([userId]);
  });

  it('deletes each model in batches until drained', async () => {
    // The first Session batch is full, so a second one runs and comes back empty.
    // @ts-expect-error - a delete only needs a row count
    mockQuery.mockImplementationOnce(async () => ({ rowCount: 2000 }));

    await revokeUserSessionsAndGrants({ pool }, userId);

    const sessionDeletes = readStatements().filter((statement) => hasModel(statement, 'Session'));
    expect(sessionDeletes).toHaveLength(2);
  });

  it('throws instead of leaving instances behind when the batch cap is reached', async () => {
    // @ts-expect-error - a delete only needs a row count
    mockQuery.mockImplementation(async () => ({ rowCount: 1 }));

    await expect(revokeUserSessionsAndGrants({ pool }, userId)).rejects.toThrow(
      /did not finish within 1000 batches/
    );
  });
});
