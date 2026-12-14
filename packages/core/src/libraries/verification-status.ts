import { type VerificationStatus } from '@logto/schemas';
import { generateStandardId } from '@logto/shared';
import { type Nullable } from '@silverhand/essentials';

import RequestError from '#src/errors/RequestError/index.js';
import type Queries from '#src/tenants/Queries.js';
import assertThat from '#src/utils/assert-that.js';

const verificationTimeout = 10 * 60 * 1000; // 10 mins

export const createVerificationStatusLibrary = (queries: Queries) => {
  const {
    findVerificationStatusByUserId,
    insertVerificationStatus,
    deleteVerificationStatusesByUserId,
  } = queries.verificationStatuses;

  const createVerificationStatus = async (userId: string, identifier: Nullable<string>) => {
    // Keep independent proofs long enough to combine them for sensitive changes (for example,
    // recent account authentication plus verification of a new primary email), but remove rows
    // that can no longer satisfy the ten-minute freshness check.
    await deleteVerificationStatusesByUserId(userId, Date.now() - verificationTimeout);

    return insertVerificationStatus({
      id: generateStandardId(),
      userId,
      verifiedIdentifier: identifier,
    });
  };

  const findRecentVerificationStatus = async (
    userId: string,
    identifier: Nullable<string>
  ): Promise<VerificationStatus | undefined> => {
    const verificationStatus = await findVerificationStatusByUserId(userId, identifier);

    if (!verificationStatus || Date.now() - verificationStatus.createdAt >= verificationTimeout) {
      return;
    }

    return verificationStatus;
  };

  const checkVerificationStatus = async (
    userId: string,
    identifier: Nullable<string>
  ): Promise<void> => {
    const verificationStatus = await findVerificationStatusByUserId(userId, identifier);

    assertThat(verificationStatus, 'session.verification_session_not_found');
    assertThat(
      Date.now() - verificationStatus.createdAt < verificationTimeout,
      new RequestError({ code: 'session.verification_failed', status: 422 })
    );
  };

  const hasRecentVerificationStatus = async (
    userId: string,
    identifiers: Array<Nullable<string>>
  ): Promise<boolean> => {
    const statuses = await Promise.all(
      identifiers.map(async (identifier) => findRecentVerificationStatus(userId, identifier))
    );

    return statuses.some(Boolean);
  };

  return {
    createVerificationStatus,
    checkVerificationStatus,
    hasRecentVerificationStatus,
  };
};
