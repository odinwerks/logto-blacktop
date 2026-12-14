import fs from 'node:fs/promises';

import { type EmailTemplateDetails, TemplateType } from '@logto/connector-kit';

import createConnector from './index.js';
import { ContextType } from './types.js';

vi.mock('node:fs/promises', () => ({
  default: {
    mkdir: vi.fn(),
    writeFile: vi.fn(),
  },
}));

const getRecord = () => {
  const [, contents] = vi.mocked(fs.writeFile).mock.lastCall ?? [];
  expect(typeof contents).toBe('string');
  return JSON.parse(String(contents)) as Record<string, unknown>;
};

const getConfig = (type: ContextType = ContextType.Html) =>
  vi.fn().mockResolvedValue({
    apiKey: 'test-api-key',
    fromEmail: 'noreply@example.com',
    templates: [
      {
        usageType: TemplateType.Generic,
        type,
        subject: 'Invitation from {{user.name}}',
        content: '<p>{{user.name}}</p>',
      },
    ],
  });

const createMockConnector = async (type: ContextType) =>
  createConnector({ getConfig: getConfig(type) });

describe('Mock email connector rendering security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should escape HTML payloads and strip subject control characters', async () => {
    const connector = await createMockConnector(ContextType.Html);
    const name = `<img src="x" onerror="alert('x')"> & more\r\nBcc: attacker@example.com\u0000`;

    await connector.sendMessage({
      to: 'to@example.com',
      type: TemplateType.Generic,
      payload: { user: { name } },
    });

    expect(getRecord()).toMatchObject({
      subject:
        'Invitation from <img src="x" onerror="alert(\'x\')"> & moreBcc: attacker@example.com',
      content:
        '<p>&lt;img src=&quot;x&quot; onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; more\r\nBcc: attacker@example.com\u0000</p>',
    });
  });

  it('should keep plaintext payloads unescaped while sanitizing the subject', async () => {
    const connector = await createMockConnector(ContextType.Text);
    const name = '<b>Logto</b> & more\r\nBcc: attacker@example.com';

    await connector.sendMessage({
      to: 'to@example.com',
      type: TemplateType.Generic,
      payload: { user: { name } },
    });

    expect(getRecord()).toMatchObject({
      subject: 'Invitation from <b>Logto</b> & moreBcc: attacker@example.com',
      content: `<p>${name}</p>`,
    });
  });

  it('should escape HTML payloads from a custom i18n template', async () => {
    const connector = await createConnector({
      getConfig: getConfig(),
      getI18nEmailTemplate: vi.fn().mockResolvedValue({
        subject: 'Invitation from {{user.name}}',
        content: '<p>{{user.name}}</p>',
        contentType: 'text/html',
      } satisfies EmailTemplateDetails),
    });
    const name = `<img src="x" onerror="alert('x')"> & more`;

    await connector.sendMessage({
      to: 'to@example.com',
      type: TemplateType.Generic,
      payload: { user: { name } },
    });

    expect(getRecord().content).toBe(
      '<p>&lt;img src=&quot;x&quot; onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; more</p>'
    );
  });

  it('should default a custom i18n template without contentType to HTML escaping', async () => {
    const connector = await createConnector({
      getConfig: getConfig(),
      getI18nEmailTemplate: vi.fn().mockResolvedValue({
        subject: 'Invitation from {{user.name}}',
        content: '<p>{{user.name}}</p>',
      } satisfies EmailTemplateDetails),
    });
    const name = '<b>Logto</b> & more';

    await connector.sendMessage({
      to: 'to@example.com',
      type: TemplateType.Generic,
      payload: { user: { name } },
    });

    expect(getRecord().content).toBe('<p>&lt;b&gt;Logto&lt;/b&gt; &amp; more</p>');
  });

  it('should keep custom i18n plaintext payloads unescaped', async () => {
    const connector = await createConnector({
      getConfig: getConfig(),
      getI18nEmailTemplate: vi.fn().mockResolvedValue({
        subject: 'Invitation from {{user.name}}',
        content: '<p>{{user.name}}</p>',
        contentType: 'text/plain',
      } satisfies EmailTemplateDetails),
    });
    const name = '<b>Logto</b> & more\r\nBcc: attacker@example.com';

    await connector.sendMessage({
      to: 'to@example.com',
      type: TemplateType.Generic,
      payload: { user: { name } },
    });

    expect(getRecord()).toMatchObject({
      subject: 'Invitation from <b>Logto</b> & moreBcc: attacker@example.com',
      content: `<p>${name}</p>`,
    });
  });
});
