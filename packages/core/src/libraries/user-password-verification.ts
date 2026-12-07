import { UsersPasswordEncryptionMethod } from '@logto/schemas';
import { argon2Verify, bcryptVerify, md5, sha1, sha256 } from 'hash-wasm';

import RequestError from '#src/errors/RequestError/index.js';
import { legacyVerify } from '#src/utils/password.js';

/**
 * A FIFO gate on expensive password hashing.
 *
 * @remarks
 * `hash-wasm` runs Argon2 and bcrypt on the calling thread, so a burst of password checks is a
 * burst of blocking CPU work: without a bound, anonymous callers spraying random identifiers make
 * the process unresponsive for everyone. The bound is deliberately process-wide and shared by real
 * and decoy verifications, so a caller cannot tell (from an overload response) whether the account
 * it named exists.
 *
 * Hashing is short enough that a small concurrency and a short queue keep legitimate traffic
 * flowing; beyond the queue the caller gets a plain 429 rather than an ever-growing backlog.
 */
export class PasswordHashLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();

    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;

      return;
    }

    if (this.queue.length >= this.maxQueued) {
      throw new RequestError({ code: 'request.rate_limited', status: 429 });
    }

    // The slot is handed over directly by `release`, so `active` already counts this task by the
    // time the wait resolves.
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  private release(): void {
    const next = this.queue.shift();

    if (next) {
      // Hand the slot straight to the next waiter: `active` stays the same, and no other
      // acquisition can slip in between the release and the hand-off.
      setImmediate(next);

      return;
    }

    this.active -= 1;
  }
}

/** The process-wide limiter every password check (real and decoy) goes through. */
export const passwordHashLimiter = new PasswordHashLimiter(2, 32);

/**
 * Precomputed Argon2i hash for decoy verification. Matches `encryptPassword` defaults
 * (see `packages/core/src/workers/tasks/argon2i.ts`: iterations=8, memorySize=8*1024,
 * parallelism=1). Derived from `logto-decoy-do-not-use` with a fixed salt; never
 * accepted as a valid password.
 */
export const decoyArgon2Hash =
  '$argon2i$v=19$m=8192,t=8,p=1$bG9ndG8tZGVjb3ktc2FsdA$mH8wiuxK7kCjJZJRxvXCN5BxUczufmGgV1stRYErj6w';

const invalidCredentialsError = () =>
  new RequestError({ code: 'session.invalid_credentials', status: 422 });

/** Hash methods that reject wrong passwords much faster than Argon2i. */
const fastPasswordEncryptionMethods = new Set<UsersPasswordEncryptionMethod>([
  UsersPasswordEncryptionMethod.MD5,
  UsersPasswordEncryptionMethod.SHA1,
  UsersPasswordEncryptionMethod.SHA256,
  UsersPasswordEncryptionMethod.Legacy,
]);

export const shouldRunDecoyOnFailure = (
  passwordEncryptionMethod?: UsersPasswordEncryptionMethod
): boolean =>
  passwordEncryptionMethod === undefined ||
  fastPasswordEncryptionMethods.has(passwordEncryptionMethod);

export const runDecoyArgon2Verify = async (password: string): Promise<void> => {
  await passwordHashLimiter.run(async () => argon2Verify({ password, hash: decoyArgon2Hash }));
};

export const rejectInvalidCredentials = async (
  password: string,
  passwordEncryptionMethod?: UsersPasswordEncryptionMethod
): Promise<never> => {
  if (shouldRunDecoyOnFailure(passwordEncryptionMethod)) {
    await runDecoyArgon2Verify(password);
  }

  throw invalidCredentialsError();
};

type VerifyPasswordParams = {
  password: string;
  passwordEncrypted: string;
  passwordEncryptionMethod: UsersPasswordEncryptionMethod;
};

export const isPasswordValid = async ({
  password,
  passwordEncrypted,
  passwordEncryptionMethod,
}: VerifyPasswordParams): Promise<boolean> => {
  switch (passwordEncryptionMethod) {
    case UsersPasswordEncryptionMethod.Argon2i:
    case UsersPasswordEncryptionMethod.Argon2id:
    case UsersPasswordEncryptionMethod.Argon2d: {
      return passwordHashLimiter.run(async () => argon2Verify({ password, hash: passwordEncrypted }));
    }
    case UsersPasswordEncryptionMethod.MD5: {
      return (await md5(password)) === passwordEncrypted;
    }
    case UsersPasswordEncryptionMethod.SHA1: {
      return (await sha1(password)) === passwordEncrypted;
    }
    case UsersPasswordEncryptionMethod.SHA256: {
      return (await sha256(password)) === passwordEncrypted;
    }
    case UsersPasswordEncryptionMethod.Bcrypt: {
      return passwordHashLimiter.run(async () => bcryptVerify({ password, hash: passwordEncrypted }));
    }
    case UsersPasswordEncryptionMethod.Legacy: {
      return legacyVerify(passwordEncrypted, password);
    }
  }
};
