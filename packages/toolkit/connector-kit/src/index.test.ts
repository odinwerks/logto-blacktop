/* eslint-disable no-script-url */
import nock from 'nock';
import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';

import {
  parseJson,
  parseJsonObject,
  replaceSendMessageHandlebars,
  replaceSendMessageSubjectHandlebars,
  validateConfig,
  getValue,
  getAccessTokenByRefreshToken,
  ConnectorErrorCodes,
  getLocalizedPayload,
  DemoConnector,
  ServiceConnector,
  demoConnectorIds,
  serviceConnectorIds,
  HostedMessagingError,
  HostedMessagingErrorReason,
} from './index.js';

describe('validateConfig', () => {
  it('valid config', () => {
    const testingTypeGuard = z.unknown();
    const testingConfig = { foo: 'foo', bar: 1, baz: true };
    expect(() => {
      validateConfig(testingConfig, testingTypeGuard);
    }).not.toThrow();
  });

  it('invalid config', () => {
    const testingTypeGuard = z.record(z.string());
    const testingConfig = { foo: 'foo', bar: 1 };
    expect(() => {
      validateConfig(testingConfig, testingTypeGuard);
    }).toThrow();
  });
});

describe('parseJson', () => {
  it('should return parsed result', () => {
    const literalContent = 'foo';
    expect(parseJson(JSON.stringify(literalContent))).toEqual(literalContent);

    const objectContent = { foo: 'foo', bar: 1, baz: true, qux: [1, '2', null] };
    expect(parseJson(JSON.stringify(objectContent))).toEqual(objectContent);
  });

  it('throw error when parsing invalid Json string', () => {
    expect(() => parseJson('[1,2,3,"4",]')).toThrow();
  });
});

describe('parseJsonObject', () => {
  it('should return parsed object', () => {
    const objectContent = { foo: 'foo', bar: 1, baz: true, qux: [1, '2', null] };
    expect(parseJsonObject(JSON.stringify(objectContent))).toEqual(objectContent);
  });

  it('throw error when parsing non-object result', () => {
    expect(() => parseJsonObject(JSON.stringify('foo'))).toThrow();
  });
});

const render = (template: string, value: string) =>
  replaceSendMessageHandlebars(template, { v: value }, { escapeHtml: true });

describe('replaceSendMessageHandlebars', () => {
  it('should replace handlebars with payload', () => {
    const template = 'Your verification code is {{code}}';
    const payload = { code: '123456' };
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your verification code is 123456'
    );
  });

  it('should not replace handlebars if payload does not contain the key', () => {
    const template = 'Your verification code is {{code}}';
    const payload = {};
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your verification code is {{code}}'
    );
  });

  it('should replace all handlebars even they are not in the predefined list for payload', () => {
    const template = 'Your verification code is {{code}} and {{foo}}';
    const payload = { code: '123456', foo: 'bar' };
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your verification code is 123456 and bar'
    );
  });

  it('should ignore handlebars that are not in the payload', () => {
    const template = 'Your verification code is {{code}} and {{foo}}';
    const payload = { code: '123456' };
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your verification code is 123456 and {{foo}}'
    );
  });

  it('should replace handlebars that have extra spaces with payload', () => {
    const template = 'Your verification code is {{     code }}';
    const payload = { code: '123456' };
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your verification code is 123456'
    );
  });

  it('should replace handlebars that have nested properties with payload', () => {
    const template =
      'Your application name is {{application.name}}, {{ application.customData.foo }}, {{ application.customData.bar }}, {{ application.customData.baz.1 }}';
    const payload = {
      application: {
        name: 'Logto',
        customData: {
          foo: 'foo',
          baz: [1, '2', null],
        },
      },
    };
    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your application name is Logto, foo, , 2'
    );
  });

  it('should not replace handlebars if root property does not exist in payload', () => {
    const template = 'Your {{ application.name }} sign in verification code is {{ code }}';
    const payload = {
      code: '123456',
    };

    expect(replaceSendMessageHandlebars(template, payload)).toEqual(
      'Your {{ application.name }} sign in verification code is 123456'
    );
  });

  it('should keep HTML metacharacters unchanged for plaintext and SMS by default', () => {
    const template = '{{message}}';
    const payload = { message: `<img src="x" onerror="alert('x')"> & more` };

    expect(replaceSendMessageHandlebars(template, payload)).toEqual(payload.message);
  });

  it('should escape HTML metacharacters in payload values for HTML bodies', () => {
    const template = '<p>{{user.name}}</p>';
    const payload = { user: { name: `<img src="x" onerror="alert('x')"> & more` } };

    expect(replaceSendMessageHandlebars(template, payload, { escapeHtml: true })).toEqual(
      '<p>&lt;img src=&quot;x&quot; onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; more</p>'
    );
  });

  it('should keep normal text values unchanged in HTML text nodes', () => {
    const payload = { code: '123456', user: { name: 'Jane Doe' } };

    expect(
      replaceSendMessageHandlebars('<p>Hi {{user.name}}, code {{code}}</p>', payload, {
        escapeHtml: true,
      })
    ).toEqual('<p>Hi Jane Doe, code 123456</p>');
  });

  it('should escape backticks in HTML text nodes', () => {
    expect(
      replaceSendMessageHandlebars('<p>{{v}}</p>', { v: 'a`b' }, { escapeHtml: true })
    ).toEqual('<p>a&#96;b</p>');
  });

  it('should keep values inside quoted attributes from breaking out', () => {
    const payload = { v: `x" onmouseover="alert(1)" '` };

    expect(
      replaceSendMessageHandlebars('<a title="{{v}}">t</a>', payload, { escapeHtml: true })
    ).toEqual('<a title="x&quot; onmouseover=&quot;alert(1)&quot; &#39;">t</a>');
    expect(
      replaceSendMessageHandlebars("<a title='{{v}}'>t</a>", payload, { escapeHtml: true })
    ).toEqual("<a title='x&quot; onmouseover=&quot;alert(1)&quot; &#39;'>t</a>");
  });

  it('should keep values inside unquoted attributes from adding attributes', () => {
    const payload = { v: 'x onmouseover=alert(1) y' };
    const result = replaceSendMessageHandlebars('<a title={{v}}>t</a>', payload, {
      escapeHtml: true,
    });

    expect(result).toEqual('<a title=x&#32;onmouseover&#61;alert(1)&#32;y>t</a>');
    expect(result).not.toMatch(/\sonmouseover/);
  });

  it('should only allow safe schemes at the start of URL attributes', () => {
    expect(render('<a href="{{v}}">x</a>', 'javascript:alert(1)')).toEqual('<a href="#">x</a>');
    expect(render('<a href="{{v}}">x</a>', ' JaVa\tScRiPt:alert(1)')).toEqual('<a href="#">x</a>');
    expect(render('<a href={{v}}>x</a>', 'data:text/html,hi')).toEqual('<a href=#>x</a>');
    expect(render('<img src="{{v}}">', 'vbscript:x')).toEqual('<img src="#">');
    expect(render('<a href="{{v}}">x</a>', 'https://example.com/?a=1&b=2')).toEqual(
      '<a href="https://example.com/?a=1&amp;b=2">x</a>'
    );
    expect(render('<a href="{{v}}">x</a>', 'mailto:a@b.c')).toEqual('<a href="mailto:a@b.c">x</a>');
    expect(render('<a href="{{v}}">x</a>', 'tel:+123')).toEqual('<a href="tel:+123">x</a>');
    expect(render('<a href="{{v}}">x</a>', '/relative/path')).toEqual(
      '<a href="/relative/path">x</a>'
    );
    expect(render('<a href="https://x.test/?q={{v}}">x</a>', 'javascript:1')).toEqual(
      '<a href="https://x.test/?q=javascript:1">x</a>'
    );
  });

  it('should reduce values in tag or attribute-name position', () => {
    expect(
      replaceSendMessageHandlebars('<a {{v}}>t</a>', { v: 'x onclick=1' }, { escapeHtml: true })
    ).toEqual('<a xonclick1>t</a>');
  });

  it('should preserve unknown handlebars when rendering HTML bodies', () => {
    const template = '<p>{{missing}} {{user.name}}</p>';
    const payload = { user: { name: '<b>Logto</b>' } };

    expect(replaceSendMessageHandlebars(template, payload, { escapeHtml: true })).toEqual(
      '<p>{{missing}} &lt;b&gt;Logto&lt;/b&gt;</p>'
    );
  });

  it('should strip control characters from rendered email subjects', () => {
    const template = 'Invitation from {{user.name}}';
    const payload = { user: { name: 'Logto\r\nBcc: attacker@example.com\u0000' } };

    expect(replaceSendMessageSubjectHandlebars(template, payload)).toEqual(
      'Invitation from LogtoBcc: attacker@example.com'
    );
  });
});

describe('getValue', () => {
  it('should return value from object', () => {
    const object = { foo: { bar: { baz: 'qux' } } };
    expect(getValue(object, 'foo')).toEqual(object.foo);
    expect(getValue(object, 'foo.bar')).toEqual(object.foo.bar);
    expect(getValue(object, 'foo.bar.baz')).toEqual('qux');
  });

  it('should return value from array', () => {
    const object = {
      list: [
        { name: 'name1', age: 1 },
        { name: 'name2', age: 2 },
      ],
    };
    expect(getValue(object, 'list')).toEqual(object.list);
    expect(getValue(object, 'list.0')).toEqual(object.list[0]);
    expect(getValue(object, 'list.0.name')).toEqual('name1');
  });

  it('should return undefined if path is not found', () => {
    const object = { foo: { bar: { baz: 'qux' } } };
    expect(getValue(object, 'foo.baz')).toEqual(undefined);
    expect(getValue(object, 'foo.bar.baz.qux')).toEqual(undefined);
  });

  it('should return undefined if path is not an object', () => {
    const object = {
      foo: 'foo',
      bar: 1,
      baz: true,
      qux: [1, '2', null],
      quux: null,
    };

    for (const key of Object.keys(object)) {
      expect(getValue(object, `${key}.foo`)).toEqual(undefined);
    }
  });
});

describe('getAccessTokenByRefreshToken', () => {
  afterEach(() => {
    nock.cleanAll();
  });

  const tokenEndpoint = 'https://example.com/oauth/token';
  const mockedConfig = {
    tokenEndpoint,
    clientId: 'client_id',
    clientSecret: 'client_secret',
  };
  const mockTokenResponse = {
    access_token: 'new_access_token',
    token_type: 'Bearer',
    expires_in: 3600,
  };
  const mockRefreshToken = 'refresh_token';

  it('should get an access token by exchanging with refresh token', async () => {
    nock(tokenEndpoint)
      .matchHeader('authorization', (value) => {
        expect(value).toEqual(
          `Basic ${Buffer.from(`${mockedConfig.clientId}:${mockedConfig.clientSecret}`).toString('base64')}`
        );
        return true;
      })
      .post('', (body) => {
        expect(body).toEqual({
          grant_type: 'refresh_token',
          refresh_token: mockRefreshToken,
        });
        return true;
      })
      .reply(200, mockTokenResponse);
    const { access_token } = await getAccessTokenByRefreshToken(mockedConfig, mockRefreshToken);
    expect(access_token).toEqual(mockTokenResponse.access_token);
  });

  it('should normalize an array `scope` to a space-delimited string', async () => {
    nock(tokenEndpoint)
      .post('')
      .reply(200, { ...mockTokenResponse, scope: ['chat:read', 'chat:edit'] });
    const { scope } = await getAccessTokenByRefreshToken(mockedConfig, mockRefreshToken);
    expect(scope).toEqual('chat:read chat:edit');
  });

  it.each([400, 403])(
    'should report a rejected refresh grant without provider details (HTTP %i)',
    async (status) => {
      nock(tokenEndpoint)
        .post('')
        .reply(status, { error: 'invalid_grant', error_description: mockRefreshToken });
      await expect(
        getAccessTokenByRefreshToken(mockedConfig, mockRefreshToken)
      ).rejects.toMatchObject({
        code: ConnectorErrorCodes.AuthorizationFailed,
        data: undefined,
        message: `ConnectorError: ${ConnectorErrorCodes.AuthorizationFailed}`,
      });
    }
  );

  it.each([
    [400, JSON.stringify({ error: 'invalid_client' })],
    [400, 'token endpoint returned plain text'],
    [503, JSON.stringify({ error: 'invalid_grant' })],
  ] as const)('should preserve other token endpoint errors (%i, %s)', async (status, body) => {
    nock(tokenEndpoint).post('').reply(status, body);
    await expect(
      getAccessTokenByRefreshToken(mockedConfig, mockRefreshToken)
    ).rejects.toMatchObject({
      code: ConnectorErrorCodes.General,
      data: { message: body },
    });
  });
});

// `getLocalizedPayload` may enrich the payload with a `t` dict; this helper exposes it for
// assertions without narrowing the inferred payload type.
const getT = (result: Record<string, unknown>): unknown => result.t;

describe('getLocalizedPayload', () => {
  const basePayload = { code: '123456', locale: 'ka' };

  it('uses the exact locale match', () => {
    const translations = {
      ka: { greeting: 'გამარჯობა' },
      en: { greeting: 'Hello' },
    };

    const result = getLocalizedPayload(basePayload, translations);

    expect(getT(result)).toEqual({ greeting: 'გამარჯობა' });
  });

  it('falls back to the parent language tag when exact locale is missing', () => {
    const translations = {
      zh: { greeting: '你好' },
      en: { greeting: 'Hello' },
    };

    const result = getLocalizedPayload({ code: '123456', locale: 'zh-CN' }, translations);

    expect(getT(result)).toEqual({ greeting: '你好' });
  });

  it("falls back to 'en' when exact locale and parent tag are missing", () => {
    const translations = {
      fr: { greeting: 'Bonjour' },
      en: { greeting: 'Hello' },
    };

    const result = getLocalizedPayload({ code: '123456', locale: 'de' }, translations);

    expect(getT(result)).toEqual({ greeting: 'Hello' });
  });

  it('falls back to the first available language when en is missing', () => {
    const translations = {
      fr: { greeting: 'Bonjour' },
      de: { greeting: 'Hallo' },
    };

    const result = getLocalizedPayload({ code: '123456', locale: 'es' }, translations);

    // First key in iteration order
    const [firstLang] = Object.keys(translations);
    expect(firstLang).toBe('fr');
    expect(getT(result)).toEqual({ greeting: 'Bonjour' });
  });

  it('returns the payload unchanged when locale is undefined', () => {
    const translations = { en: { greeting: 'Hello' } };

    const result = getLocalizedPayload({ code: '123456' }, translations);

    expect(result).toEqual({ code: '123456' });
    expect(getT(result)).toBeUndefined();
  });

  it('returns the payload unchanged when translations is undefined', () => {
    const result = getLocalizedPayload(basePayload);

    expect(result).toEqual(basePayload);
    expect(getT(result)).toBeUndefined();
  });

  it('returns the payload unchanged when translations is empty', () => {
    const result = getLocalizedPayload(basePayload, {});

    expect(result).toEqual(basePayload);
    expect(getT(result)).toBeUndefined();
  });

  it('returns the payload unchanged for a malformed locale string and never throws', () => {
    const translations = { en: { greeting: 'Hello' } };

    // Various malformed locales must not throw and must not inject `t`
    const malformed = ['', '---', '123', '   ', '__proto__'];

    for (const locale of malformed) {
      expect(() => getLocalizedPayload({ code: '123456', locale }, translations)).not.toThrow();
    }

    const result = getLocalizedPayload({ code: '123456', locale: '---' }, translations);
    expect(getT(result)).toBeUndefined();
  });

  it('does not mutate the original payload', () => {
    const translations = { ka: { greeting: 'გამარჯობა' } };
    const payload = { code: '123456', locale: 'ka' };

    getLocalizedPayload(payload, translations);

    expect(payload).toEqual({ code: '123456', locale: 'ka' });
    expect(getT(payload)).toBeUndefined();
  });

  it('does not mutate the translations dictionary', () => {
    const translations = { ka: { greeting: 'გამარჯობა' } };
    const originalTranslations: typeof translations = {
      ka: { greeting: translations.ka.greeting },
    };

    getLocalizedPayload({ code: '123456', locale: 'ka' }, translations);

    expect(translations).toEqual(originalTranslations);
  });
});

/* eslint-enable no-script-url */
describe('connector identifiers and hosted messaging exports', () => {
  it('excludes legacy logto-sms from demo connectors and exposes ServiceConnector.Sms', () => {
    expect(DemoConnector).toEqual({
      Social: 'logto-social-demo',
    });
    expect(demoConnectorIds).toEqual(['logto-social-demo']);
    expect(demoConnectorIds).not.toContain('logto-sms');

    expect(ServiceConnector).toEqual({
      Email: 'logto-email',
      Sms: 'logto-sms-service',
    });
    expect(serviceConnectorIds).toEqual(['logto-email', 'logto-sms-service']);
  });

  it('re-exports HostedMessagingError from root entrypoint', () => {
    const error = new HostedMessagingError({
      reason: HostedMessagingErrorReason.InsufficientBalance,
    });

    expect(error).toBeInstanceOf(HostedMessagingError);
    expect(error.code).toBe(ConnectorErrorCodes.UsageLimitExceeded);
    expect(error.reason).toBe(HostedMessagingErrorReason.InsufficientBalance);
  });
});
