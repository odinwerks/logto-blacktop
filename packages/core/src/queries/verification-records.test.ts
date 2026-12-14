import { VerificationRecords } from '@logto/schemas';
import { createMockPool, createMockQueryResult, sql } from '@silverhand/slonik';

import { convertToIdentifiers } from '#src/utils/sql.js';
import type { QueryType } from '#src/utils/test-utils.js';
import { expectSqlAssert } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const mockQuery: jest.MockedFunction<QueryType> = jest.fn();

const pool = createMockPool({
  query: async (sql, values) => mockQuery(sql, values),
});

const { VerificationRecordQueries } = await import('./verification-records.js');

const queries = new VerificationRecordQueries(pool);

describe('VerificationRecordQueries', () => {
  const { table, fields } = convertToIdentifiers(VerificationRecords);
  const id = 'verification-record-id';
  const userId = 'user-id';
  const record = {
    id,
    userId,
    data: { type: 'Password' },
    expiresAt: Date.now() + 60_000,
  };

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('atomically consumes an active record for the matching user and rejects the next use', async () => {
    const expectSql = sql`
      delete from ${table}
      where ${fields.id} = $1
      and ${fields.userId} = $2
      and ${fields.expiresAt} > now()
      returning *
    `;

    mockQuery
      .mockImplementationOnce(async (sql, values) => {
        expectSqlAssert(sql, expectSql.sql);
        expect(values).toEqual([id, userId]);

        // The JSONB `data` column is returned as an object, which QueryResultRow does not model.
        return createMockQueryResult([record] as never);
      })
      .mockResolvedValueOnce(createMockQueryResult([]));

    await expect(queries.consumeActiveVerificationRecordByIdAndUserId(id, userId)).resolves.toEqual(
      record
    );
    await expect(
      queries.consumeActiveVerificationRecordByIdAndUserId(id, userId)
    ).resolves.toBeNull();
  });
});
