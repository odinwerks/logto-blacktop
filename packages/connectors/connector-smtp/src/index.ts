import { assert, conditional, trySafe } from '@silverhand/essentials';

import type {
  GetConnectorConfig,
  CreateConnector,
  EmailConnector,
  SendMessageFunction,
  SendMessagePayload,
  GetI18nEmailTemplate,
  EmailTemplateDetails,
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
import nodemailer from 'nodemailer';
import type Mail from 'nodemailer/lib/mailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

import { defaultMetadata } from './constant.js';
import { ContextType, type SmtpConfig, smtpConfigGuard } from './types.js';

const buildMailOptions = (
  config: SmtpConfig,
  template: SmtpConfig['templates'][number] | EmailTemplateDetails,
  payload: SendMessagePayload,
  to: string
): Mail.Options => {
  const isHtml = template.contentType !== ContextType.Text;
  const renderedContent = replaceSendMessageHandlebars(template.content, payload, {
    escapeHtml: isHtml,
  });

  return {
    to,
    replyTo:
      'replyTo' in template && template.replyTo
        ? replaceSendMessageHandlebars(template.replyTo, payload)
        : config.replyTo,
    from:
      'sendFrom' in template && template.sendFrom
        ? replaceSendMessageHandlebars(template.sendFrom, payload)
        : config.fromEmail,
    subject: replaceSendMessageSubjectHandlebars(template.subject, payload),
    [isHtml ? 'html' : 'text']: renderedContent,
    ...conditional(
      config.customHeaders &&
        Object.entries(config.customHeaders).length > 0 && {
          headers: config.customHeaders,
        }
    ),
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
    validateConfig(config, smtpConfigGuard);
    const { translations } = config;

    const customTemplate = await trySafe(async () => getI18nEmailTemplate?.(type, payload.locale));
    const template = customTemplate ?? getConfigTemplateByType(type, config);

    assert(
      template,
      new ConnectorError(
        ConnectorErrorCodes.TemplateNotFound,
        `Template not found for type: ${type}`
      )
    );

    // Resolve the per-locale translation dictionary (`payload.t`) from `config.translations` so
    // that `{{t.key}}` placeholders resolve to the end-user's language. When no translations are
    // configured, this is a back-compatible no-op (payload unchanged).
    const localizedPayload = getLocalizedPayload(payload, translations);

    // Nodemailer chooses its transport and connection behavior from every key it receives, so it
    // only gets the options the guard declares.
    // eslint-disable-next-line no-restricted-syntax -- nodemailer's `AuthenticationTypeLogin` types `user`/`pass` as required strings, but at runtime it treats them as optional (skipping auth when absent). Our schema widens these to support relays that authorize by source.
    const configOptions = smtpConfigGuard.parse(config) as SMTPTransport.Options;
    const transporter = nodemailer.createTransport(configOptions);
    const mailOptions = buildMailOptions(config, template, localizedPayload, to);

    try {
      return await transporter.sendMail(mailOptions);
    } catch (error: unknown) {
      throw new ConnectorError(
        ConnectorErrorCodes.General,
        error instanceof Error ? error.message : ''
      );
    }
  };

const createSmtpConnector: CreateConnector<EmailConnector> = async ({
  getConfig,
  getI18nEmailTemplate,
}) => {
  return {
    metadata: defaultMetadata,
    type: ConnectorType.Email,
    configGuard: smtpConfigGuard,
    sendMessage: sendMessage(getConfig, getI18nEmailTemplate),
  };
};

export default createSmtpConnector;
