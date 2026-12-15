/* eslint-disable @silverhand/fp/no-let, @silverhand/fp/no-mutation, no-bitwise, unicorn/consistent-function-scoping, unicorn/numeric-separators-style */
import { describe, expect, it } from 'vitest';

import {
  dateRegEx,
  domainRegEx,
  emailOrEmailDomainRegEx,
  emailRegEx,
  isValidCustomTenantId,
} from './regex.js';

const forbiddenCharacters = new Set([...'"(),:;<>@[\\]']);

/**
 * Plain (non-regex) reference implementation of the `emailRegEx` specification, used to check the
 * regular expression against a pseudo-random corpus.
 */
const isValidEmailReference = (value: string): boolean => {
  if (value.length > 254) {
    return false;
  }

  const isAllowed = (character: string) =>
    !/\s/u.test(character) && !/\p{Cc}/u.test(character) && !forbiddenCharacters.has(character);

  const at = value.indexOf('@');

  if (at < 1 || at > 64) {
    return false;
  }

  const local = value.slice(0, at);
  const domain = value.slice(at + 1);

  if (![...local].every((character) => isAllowed(character))) {
    return false;
  }

  const labels = domain.split('.');

  return (
    labels.length >= 2 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        [...label].every((character) => isAllowed(character) && character !== "'")
    )
  );
};

describe('emailRegEx', () => {
  it('should accept syntactically valid email addresses', () => {
    for (const email of [
      'a@b.c',
      'foo.bar@example.com',
      'a@b.c.d',
      "o'brien@example.com",
      "'a@b.c",
      "a'@b.c",
      'first+tag@example.com',
      "!#$%&'*+/=?^_`{|}~-@example.com",
      `${'a'.repeat(64)}@example.com`,
    ]) {
      expect(emailRegEx.test(email), email).toBe(true);
    }
  });

  it('should reject invalid email addresses', () => {
    for (const email of [
      'a@b',
      'a@.c',
      'a@b.',
      '@b.c',
      'a@',
      'a b@c.d',
      'a@b.c\n',
      '',
      ' a@b.c',
      // Multiple `@`, empty domain labels and address lists (upstream advisory hardening).
      '@@b.c',
      'a@.b.c',
      'a@b..c',
      'a@b.c,d@e.f',
    ]) {
      expect(emailRegEx.test(email), JSON.stringify(email)).toBe(false);
    }
  });

  it('should reject HTML metacharacters in every part of the address', () => {
    for (const email of [
      '<img/src=x/onerror=alert(1)>@example.com',
      'foo<bar@example.com',
      'foo>bar@example.com',
      'foo"bar@example.com',
      '"foo"@example.com',
      'foo@exa"mple.com',
      "foo@exa'mple.com",
      'foo@example.c<om',
    ]) {
      expect(emailRegEx.test(email), JSON.stringify(email)).toBe(false);
    }
  });

  it('should reject control characters and over-long addresses', () => {
    for (const email of [
      'a\u0000b@example.com',
      'a\u007Fb@example.com',
      'a@exa\u0001mple.com',
      `${'a'.repeat(65)}@example.com`,
      `a@${'b'.repeat(250)}.com`,
    ]) {
      expect(emailRegEx.test(email), JSON.stringify(email)).toBe(false);
    }
  });

  it('should match the reference implementation', () => {
    const alphabet = ['a', '@', '.', ' ', '-', "'", ','];

    const check = (value: string) => {
      expect(emailRegEx.test(value), JSON.stringify(value)).toBe(isValidEmailReference(value));
    };

    const walk = (prefix: string, depth: number) => {
      check(prefix);

      if (depth === 0) {
        return;
      }

      for (const character of alphabet) {
        walk(prefix + character, depth - 1);
      }
    };

    walk('', 5);

    // Deterministic pseudo-random corpus (never `Math.random`, so failures are reproducible).
    const wide = [...'abcXYZ019@.-_+!#$%&*()[]{}<>/\\,:;\' \t\n\r', 'é', '😀'];
    let seed = 0x2f6e_2b1;

    for (let index = 0; index < 20_000; index += 1) {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      const length = seed % 31;
      let value = '';

      for (let position = 0; position < length; position += 1) {
        seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
        value += wide[seed % wide.length];
      }

      check(value);
    }
  });

  it('should evaluate 100 kB adversarial inputs in linear time', () => {
    const adversarial = [
      `a@${'x'.repeat(100_000)}`,
      `a@${'x'.repeat(100_000)} y`,
      `a@b${'.'.repeat(100_000)} c`,
      `${'a'.repeat(100_000)}@`,
      '@'.repeat(100_000),
      `a@${'x.'.repeat(50_000)} y`,
    ];

    for (const value of adversarial) {
      emailRegEx.test(value); // Warm up the regular expression engine.

      const start = performance.now();
      emailRegEx.test(value);
      const elapsed = performance.now() - start;

      expect(elapsed, `${value.slice(0, 8)}... took ${elapsed}ms`).toBeLessThan(50);
    }
  });
});

describe('Regular expressions should work as expected', () => {
  it('should allow valid domains that consists of 3 parts. E.g. foo.bar.com', () => {
    expect(domainRegEx.test('foo.bar.com')).toBe(true);
    expect(domainRegEx.test('foo1.bar.com')).toBe(true);
    expect(domainRegEx.test('foo.bar1.com')).toBe(true);
    expect(domainRegEx.test('1foo.bar.com')).toBe(true);
    expect(domainRegEx.test('f.bar.co')).toBe(true);
    expect(domainRegEx.test('f.b.com')).toBe(true);
    expect(domainRegEx.test('1.b.tk')).toBe(true);
  });

  it('should not allow domains that consists of 2 parts. E.g. bar.com', () => {
    expect(domainRegEx.test('bar.com')).toBe(false);
    expect(domainRegEx.test('b.co')).toBe(false);
  });

  it('should handle domains that contains dash in the middle. E.g. auth-gate.bar.com', () => {
    expect(domainRegEx.test('auth-gate.bar.com')).toBe(true);
    expect(domainRegEx.test('auth-.bar.com')).toBe(false);
    expect(domainRegEx.test('-auth.bar.com')).toBe(false);
    expect(domainRegEx.test('auth.bar-foo.com')).toBe(true);
  });

  describe('domainRegEx', () => {
    it('should not allow partial email address without proper domain', () => {
      expect(domainRegEx.test('foo.bar')).toBe(false);
      expect(domainRegEx.test('foo.bar@')).toBe(false);
      expect(domainRegEx.test('foo.bar@com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo.bar@.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@-example.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example-.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example..com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example_.com')).toBe(false);
    });

    it('should allow full email address', () => {
      expect(emailOrEmailDomainRegEx.test('bar@example.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('foo.bar@example.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('foo.bar@example-bar.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('foo+bar@example.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('foo@example.c')).toBe(true);
    });

    it('should not allow partial full email address matches', () => {
      expect(emailOrEmailDomainRegEx.test('foo@example.com extra')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example.com,extra')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo@example.com\n')).toBe(false);
    });

    it('should not allow partial email domain without @ mark', () => {
      expect(emailOrEmailDomainRegEx.test('foo.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('foo.bar.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('example')).toBe(false);
    });

    it('should allow email domain with @ mark', () => {
      expect(emailOrEmailDomainRegEx.test('@example.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('@foo.bar.com')).toBe(true);
      expect(emailOrEmailDomainRegEx.test('@example-bar.com')).toBe(true);
    });

    it('should not allow invalid email domain with @ mark', () => {
      expect(emailOrEmailDomainRegEx.test('@example')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('@-example.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('@example-.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('@example..com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('@example_.com')).toBe(false);
      expect(emailOrEmailDomainRegEx.test('@example.com extra')).toBe(false);
    });
  });

  describe('emailRegEx', () => {
    it('should allow common email addresses', () => {
      expect(emailRegEx.test('foo@bar.com')).toBe(true);
      expect(emailRegEx.test('a.b+c@x.y.co')).toBe(true);
      expect(emailRegEx.test("o'brien@example.io")).toBe(true);
      expect(emailRegEx.test('用户@例子.广告')).toBe(true);
    });

    it('should not allow more than one @ or a list of addresses', () => {
      expect(emailRegEx.test('foo@bar@baz.com')).toBe(false);
      expect(emailRegEx.test('a@b.com,c@d.com')).toBe(false);
    });

    it('should not allow quoted, bracketed or empty domain labels', () => {
      expect(emailRegEx.test('"x"@b.com')).toBe(false);
      expect(emailRegEx.test('a@[1.2.3.4]')).toBe(false);
      expect(emailRegEx.test('a@b..com')).toBe(false);
      expect(emailRegEx.test('a@.b.com')).toBe(false);
      expect(emailRegEx.test('a@b.com.')).toBe(false);
    });

    it.each([
      ' ',
      '"',
      '(',
      ')',
      ',',
      ':',
      ';',
      '<',
      '>',
      '[',
      '\\',
      ']',
      '\u0001',
      '\u007F',
      '\u0085',
    ])('should not allow %j in the local part or domain', (character) => {
      expect(emailRegEx.test(`a${character}b@c.com`)).toBe(false);
      expect(emailRegEx.test(`a@b${character}c.com`)).toBe(false);
    });

    it('should reject long invalid input in linear time', () => {
      const start = performance.now();

      expect(emailRegEx.test('@.'.repeat(1024) + ' ')).toBe(false);
      expect(emailRegEx.test('a@' + 'b.'.repeat(16_384) + ' ')).toBe(false);
      expect(performance.now() - start).toBeLessThan(100);
    });
  });

  describe('dateRegEx', () => {
    it('should allow a full yyyy-MM-dd date', () => {
      expect(dateRegEx.test('2020-01-01')).toBe(true);
      expect(dateRegEx.test('1999-12-31')).toBe(true);
    });

    it('should not allow a valid date prefix followed by trailing input', () => {
      expect(dateRegEx.test('2020-01-01xyz')).toBe(false);
      expect(dateRegEx.test('2020-01-01T00:00:00Z')).toBe(false);
      expect(dateRegEx.test('2020-01-01 ')).toBe(false);
    });
  });

  it('should limit custom tenant IDs to 36 characters', () => {
    expect(isValidCustomTenantId('a'.repeat(36))).toBe(true);
    expect(isValidCustomTenantId('a'.repeat(37))).toBe(false);
  });
});

/* eslint-enable @silverhand/fp/no-let, @silverhand/fp/no-mutation, no-bitwise, unicorn/consistent-function-scoping, unicorn/numeric-separators-style */
