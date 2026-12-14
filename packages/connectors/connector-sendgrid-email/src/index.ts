import { assert, conditional, trySafe } from '@silverhand/essentials';
import { got, HTTPError } from 'got';

import type {
  GetConnectorConfig,
  SendMessageFunction,
  CreateConnector,
  EmailConnector,
  GetI18nEmailTemplate,
  EmailTemplateDetails,
  SendMessagePayload,
} from '@logto/connector-kit';
import {
  ConnectorError,
  ConnectorErrorCodes,
  validateConfig,
  ConnectorType,
  replaceSendMessageHandlebars,
  replaceSendMessageSubjectHandlebars,
  getConfigTemplateByType,
  getLocalizedPayload,
} from '@logto/connector-kit';

import { defaultMetadata, endpoint } from './constant.js';
import { ContextType, sendGridMailConfigGuard } from './types.js';
import type { PublicParameters, SendGridMailConfig } from './types.js';

const buildParametersFromDefaultTemplate = (
  to: string,
  config: SendGridMailConfig,
  template: SendGridMailConfig['templates'][0],
  payload: SendMessagePayload
): PublicParameters => {
  return {
    personalizations: [{ to: [{ email: to }] }],
    from: {
      email: config.fromEmail,
      ...conditional(config.fromName && { name: config.fromName }),
    },
    subject: replaceSendMessageSubjectHandlebars(template.subject, payload),
    content: [
      {
        type: template.type,
        value: replaceSendMessageHandlebars(template.content, payload, {
          escapeHtml: template.type === ContextType.Html,
        }),
      },
    ],
  };
};

const buildParametersFromCustomTemplate = (
  to: string,
  config: SendGridMailConfig,
  { subject, content, sendFrom, replyTo, contentType = 'text/html' }: EmailTemplateDetails,
  payload: SendMessagePayload
): PublicParameters => {
  const fromName = sendFrom ? replaceSendMessageHandlebars(sendFrom, payload) : config.fromName;

  return {
    personalizations: [{ to: [{ email: to }] }],
    from: {
      email: config.fromEmail,
      // If sendFrom is provided, we will replace the handlebars with the payload
      ...conditional(fromName && { name: fromName }),
    },
    ...conditional(
      replyTo && { reply_to: { email: replaceSendMessageHandlebars(replyTo, payload) } }
    ),
    subject: replaceSendMessageSubjectHandlebars(subject, payload),
    content: [
      {
        type: contentType === 'text/html' ? ContextType.Html : ContextType.Text,
        value: replaceSendMessageHandlebars(content, payload, {
          escapeHtml: contentType === 'text/html',
        }),
      },
    ],
  };
};

const sendMessage =
  (
    getConfig: GetConnectorConfig,
    getI18nEmailTemplate?: GetI18nEmailTemplate
  ): SendMessageFunction =>
  async (data, inputConfig) => {
    const { to, type, payload } = data;
    const config = inputConfig ?? (await getConfig(defaultMetadata.id));
    validateConfig(config, sendGridMailConfigGuard);
    const { apiKey, translations } = config;

    const customTemplate = await trySafe(async () => getI18nEmailTemplate?.(type, payload.locale));

    const template = getConfigTemplateByType(type, config);

    // Resolve the per-locale translation dictionary (`payload.t`) from `config.translations` so
    // that `{{t.key}}` placeholders resolve to the end-user's language. A back-compatible no-op when
    // no translations are configured.
    const localizedPayload = getLocalizedPayload(payload, translations);

    const parameters = customTemplate
      ? buildParametersFromCustomTemplate(to, config, customTemplate, localizedPayload)
      : template && buildParametersFromDefaultTemplate(to, config, template, localizedPayload);

    assert(parameters, new ConnectorError(ConnectorErrorCodes.TemplateNotFound));

    try {
      return await got.post(endpoint, {
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
        },
        json: parameters,
      });
    } catch (error: unknown) {
      if (error instanceof HTTPError) {
        const {
          response: { body: rawBody },
        } = error;

        assert(
          typeof rawBody === 'string',
          new ConnectorError(
            ConnectorErrorCodes.InvalidResponse,
            `Invalid response raw body type: ${typeof rawBody}`
          )
        );

        throw new ConnectorError(ConnectorErrorCodes.General, rawBody);
      }

      throw new ConnectorError(ConnectorErrorCodes.General, error);
    }
  };

const createSendGridMailConnector: CreateConnector<EmailConnector> = async ({
  getConfig,
  getI18nEmailTemplate,
}) => {
  return {
    metadata: defaultMetadata,
    type: ConnectorType.Email,
    configGuard: sendGridMailConfigGuard,
    sendMessage: sendMessage(getConfig, getI18nEmailTemplate),
  };
};

export default createSendGridMailConnector;
