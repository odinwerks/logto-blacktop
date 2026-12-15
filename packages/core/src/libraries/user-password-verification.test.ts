import { UsersPasswordEncryptionMethod } from '@logto/schemas';
import { argon2id, argon2Verify } from 'hash-wasm';

import {
  PasswordHashLimiter,
  decoyArgon2Hash,
  isPasswordDigestCostAllowed,
  isPasswordValid,
  rejectInvalidCredentials,
  runDecoyArgon2Verify,
  shouldRunDecoyOnFailure,
} from './user-password-verification.js';

/** A promise plus the handles to settle it, so a task can be observed mid-flight. */
const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveTask) => {
    // eslint-disable-next-line @silverhand/fp/no-mutation
    resolve = resolveTask;
  });

  return { promise, resolve };
};

const flush = async () => {
  for (let index = 0; index < 5; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

describe('PasswordHashLimiter', () => {
  it('runs up to maxConcurrent tasks at once and queues the rest', async () => {
    const limiter = new PasswordHashLimiter(2, 4);
    const first = createDeferred();
    const second = createDeferred();
    const third = createDeferred();
    const started: number[] = [];

    const tasks = [first, second, third].map(async (deferred, index) =>
      limiter.run(async () => {
        // Recorded once the limiter admits the task, not when it is submitted.
        started.push(index);
        await deferred.promise;

        return index;
      })
    );

    await flush();
    expect(started).toStrictEqual([0, 1]);

    first.resolve();
    await flush();
    expect(started).toStrictEqual([0, 1, 2]);

    second.resolve();
    third.resolve();
    await expect(Promise.all(tasks)).resolves.toStrictEqual([0, 1, 2]);
  });

  it('rejects with a 429 when the queue is full', async () => {
    const limiter = new PasswordHashLimiter(1, 1);
    const holding = createDeferred();
    const running = limiter.run(async () => {
      await holding.promise;
    });
    const queued = limiter.run(async () => {
      await holding.promise;
    });

    await expect(limiter.run(async () => undefined)).rejects.toMatchObject({
      code: 'request.rate_limited',
      status: 429,
    });

    holding.resolve();
    await Promise.all([running, queued]);
  });

  it('releases the slot when a task throws', async () => {
    const limiter = new PasswordHashLimiter(1, 0);

    await expect(
      limiter.run(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    await expect(limiter.run(async () => 'after')).resolves.toBe('after');
  });
});

describe('isPasswordValid', () => {
  // Cheap Argon2 parameters: this only has to prove the verifier still works through the limiter.
  const hashArgon2id = async (password: string): Promise<string> =>
    argon2id({
      password,
      salt: 'logto-test-salt',
      iterations: 1,
      memorySize: 256,
      parallelism: 1,
      hashLength: 32,
      outputType: 'encoded',
    });

  it('verifies a correct Argon2id password through the limiter', async () => {
    const passwordEncrypted = await hashArgon2id('correct-horse');

    await expect(
      isPasswordValid({
        password: 'correct-horse',
        passwordEncrypted,
        passwordEncryptionMethod: UsersPasswordEncryptionMethod.Argon2id,
      })
    ).resolves.toBe(true);
  });

  it('rejects a wrong Argon2id password', async () => {
    const passwordEncrypted = await hashArgon2id('correct-horse');

    await expect(
      isPasswordValid({
        password: 'wrong-horse',
        passwordEncrypted,
        passwordEncryptionMethod: UsersPasswordEncryptionMethod.Argon2id,
      })
    ).resolves.toBe(false);
  });

  it('still verifies fast legacy hashes without the limiter', async () => {
    await expect(
      isPasswordValid({
        password: 'password',
        passwordEncrypted: '5f4dcc3b5aa765d61d8327deb882cf99',
        passwordEncryptionMethod: UsersPasswordEncryptionMethod.MD5,
      })
    ).resolves.toBe(true);
  });
});

describe('decoy verification', () => {
  it('runs the decoy Argon2 verify without throwing', async () => {
    await expect(runDecoyArgon2Verify('anything')).resolves.toBeUndefined();
    // The decoy hash is a real Argon2i hash of the literal decoy string; callers discard the
    // boolean, so what matters is that verification completes rather than throwing.
    await expect(
      argon2Verify({ password: 'logto-decoy-do-not-use', hash: decoyArgon2Hash })
    ).resolves.toBe(true);
  });

  it('runs the decoy for missing accounts and fast legacy methods only', () => {
    expect(shouldRunDecoyOnFailure()).toBe(true);
    expect(shouldRunDecoyOnFailure(UsersPasswordEncryptionMethod.MD5)).toBe(true);
    expect(shouldRunDecoyOnFailure(UsersPasswordEncryptionMethod.Argon2id)).toBe(false);
  });

  it('rejects unknown accounts with invalid credentials after the decoy', async () => {
    await expect(rejectInvalidCredentials('anything')).rejects.toMatchObject({
      code: 'session.invalid_credentials',
      status: 422,
    });
  });
});

const { Argon2id, Bcrypt } = UsersPasswordEncryptionMethod;

// Digests of `password` from hash-wasm, at `m=1024,t=1024,p=1` and at cost 14.
const argon2Digest = (parameters: string) =>
  `$argon2id$v=19$${parameters}$bG9ndG8tY29zdC1saW1pdA$NiWLcsvht1ppsnnvMLGKKSmS7CkkLhQA2tNpT9et3UE`;
const bcryptDigest = (cost: string) =>
  `$2a$${cost}$ZE7lbE6rW07xbAzqYUznb.shiAITZftY4qEGPLwu3jzVM6XEwpLEy`;

describe('isPasswordDigestCostAllowed()', () => {
  it.each(['m=131072,t=8,p=1', 'm=8,t=131072,p=1', 'm=4096,t=256,p=255'])(
    'allows an Argon2 digest with %s',
    (parameters) => {
      expect(isPasswordDigestCostAllowed(Argon2id, argon2Digest(parameters))).toBe(true);
    }
  );

  it.each([
    'm=131073,t=1,p=1',
    'm=131072,t=9,p=1',
    'm=8,t=131073,p=1',
    'm=4096,t=1,p=256',
    't=1,m=8,p=1',
    'm=16,t=0,p=1',
    'm=16,t=2,p=0',
    'm=15,t=2,p=2',
  ])('refuses an Argon2 digest with %s', (parameters) => {
    expect(isPasswordDigestCostAllowed(Argon2id, argon2Digest(parameters))).toBe(false);
  });

  it.each([
    ['c2FsdHNhbHQ', 'aGFzaA', true],
    ['c2FsdHNhbA', 'aGFzaA', false],
    ['c2FsdHNhbHQ', 'aGFzh', false],
  ])('checks the Argon2 salt %s and hash %s lengths', (salt, hash, expected) => {
    const digest = `$argon2id$v=19$m=16,t=2,p=1$${salt}$${hash}`;

    expect(isPasswordDigestCostAllowed(Argon2id, digest)).toBe(expected);
  });

  it('allows Bcrypt costs from 4 to 14', () => {
    expect(isPasswordDigestCostAllowed(Bcrypt, bcryptDigest('04'))).toBe(true);
    expect(isPasswordDigestCostAllowed(Bcrypt, bcryptDigest('14'))).toBe(true);
    expect(isPasswordDigestCostAllowed(Bcrypt, bcryptDigest('03'))).toBe(false);
    expect(isPasswordDigestCostAllowed(Bcrypt, bcryptDigest('15'))).toBe(false);
  });
});

describe('isPasswordValid()', () => {
  it.each([
    [Argon2id, argon2Digest('m=1024,t=1024,p=1')],
    [Bcrypt, bcryptDigest('14')],
  ])(
    'verifies a %s digest at the cost limits',
    async (passwordEncryptionMethod, passwordEncrypted) => {
      await expect(
        isPasswordValid({ password: 'password', passwordEncrypted, passwordEncryptionMethod })
      ).resolves.toBe(true);
    },
    15_000
  );
});
