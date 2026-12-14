import { type VerificationStatus, VerificationStatuses } from '@logto/schemas';
import { type Nullable } from '@silverhand/essentials';
import type { CommonQueryMethods } from '@silverhand/slonik';
import { sql } from '@silverhand/slonik';

import { buildInsertIntoWithPool } from '#src/database/insert-into.js';
import { convertToIdentifiers } from '#src/utils/sql.js';

const { table, fields } = convertToIdentifiers(VerificationStatuses);

export const createVerificationStatusQueries = (pool: CommonQueryMethods) => {
  const findVerificationStatusByUserId = async (userId: string, identifier: Nullable<string>) =>
    pool.maybeOne<VerificationStatus>(sql`
      select ${sql.join(Object.values(fields), sql`, `)}
      from ${table}
      where ${fields.userId}=${userId}
        and ${fields.verifiedIdentifier} is not distinct from ${identifier}
      order by ${fields.createdAt} desc
      limit 1
    `);

  const insertVerificationStatus = buildInsertIntoWithPool(pool)(VerificationStatuses, {
    returning: true,
  });

  const deleteVerificationStatusesByUserId = async (userId: string, before?: number) => {
    await pool.query(sql`
      delete from ${table}
      where ${fields.userId}=${userId}
        ${
          before === undefined
            ? sql``
            : sql`and ${fields.createdAt} < to_timestamp(${before}::double precision / 1000)`
        }
    `);
  };

  return {
    findVerificationStatusByUserId,
    insertVerificationStatus,
    deleteVerificationStatusesByUserId,
  };
};
