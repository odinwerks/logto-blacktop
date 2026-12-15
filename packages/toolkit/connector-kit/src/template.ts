import { z, type ZodType, type ZodTypeDef } from 'zod';

import { escapeHtmlCharacters, getHtmlContext } from './html-escape.js';
import {
  type EmailMailbox,
  hasUnresolvedHandlebar,
  parseMailbox,
  stripHeaderControlChars,
} from './smtp-mailbox.js';
import { type EmailTemplateDetails, type SendMessagePayload } from './types/index.js';

export const getValue = (object: Record<string, unknown>, path: string): unknown | undefined => {
  return path.split('.').reduce<unknown | undefined>((current, part) => {
    // Return undefined if the current value is not an object
    if (!current || typeof current !== 'object') {
      return;
    }

    // eslint-disable-next-line no-restricted-syntax -- indexing an already-checked object record by path segment
    return (current as Record<string, unknown>)[part];
  }, object);
};

/**
 * Replace all handlebars that match the keys in {@link SendMessagePayload} with the payload
 * values.
 *
 * - If the payload does not contain the root property, the handlebars will not be replaced.
 * - If the payload contains the root property but does not contain the nested property,
 *  the handlebars will be replaced with an empty string.
 *
 * - HTML metacharacters in payload values are escaped only when `escapeHtml` is enabled. Keep
 *   this disabled for plaintext email bodies and SMS messages. Escaping is context-aware: values
 *   in unquoted attributes also lose whitespace and `=`, values at the start of URL attributes
 *   (`href`, `src`, ...) must use `http`, `https`, `mailto` or `tel` (else `#`), and values in
 *   tag or attribute-name position are reduced to `[A-Za-z0-9_-]`.
 *
 * @param template The template to replace the handlebars with.
 * @param payload The payload to replace the handlebars with.
 * @param options Whether to escape HTML metacharacters in substituted payload values.
 * @returns The replaced template.
 *
 * @example
 * ```ts
 * replaceSendMessageHandlebars('Your verification code is {{code}}', { code: '123456' });
 * // 'Your verification code is 123456'
 *
 * replaceSendMessageHandlebars('Your application name is {{application.name}}', { application: { name: 'Logto' } });
 * // 'Your application name is Logto'
 *
 * replaceSendMessageHandlebars('Your application name is {{application.name}}', { application: {}});
 * // 'Your application name is '
 * ```
 *
 * @example
 * ```ts
 * replaceSendMessageHandlebars('Your verification code is {{code}}', {});
 * // 'Your verification code is {{code}}'
 *
 * replaceSendMessageHandlebars('Your application name is {{application.name}}', {});
 * // 'Your application name is {{application.name}}'
 * ```
 */
export const replaceSendMessageHandlebars = (
  template: string,
  payload: SendMessagePayload,
  { escapeHtml = false }: { escapeHtml?: boolean } = {}
): string => {
  const regex = /{{\s*([\w.]+)\s*}}/g;

  return template.replaceAll(regex, (handleBar, key: string, offset: number) => {
    const baseKey = key.split('.')[0];
    // If the root variable does not exist in the payload, return the original key
    if (!(baseKey && baseKey in payload)) {
      return handleBar;
    }

    const value = getValue(payload, key);
    const renderedValue = String(value ?? '');

    return escapeHtml
      ? escapeHtmlCharacters(renderedValue, getHtmlContext(template, offset))
      : renderedValue;
  });
};

/**
 * Render an email subject and strip ASCII control characters that could inject SMTP headers.
 */
export const replaceSendMessageSubjectHandlebars = (
  template: string,
  payload: SendMessagePayload
): string => stripHeaderControlChars(replaceSendMessageHandlebars(template, payload));

/**
 * Parses an optional rendered string, trimming whitespace and converting empty or
 * whitespace-only strings to `undefined`.
 */
export const optionalNonEmptyStringGuard = z
  .string()
  .transform((value) => {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  .optional();

/**
 * Parses an optional rendered header value (such as a sender display name or subject),
 * stripping ASCII control characters, trimming whitespace, and converting empty results
 * to `undefined`.
 */
export const optionalHeaderStringGuard = z
  .string()
  .transform((value) => {
    const sanitized = stripHeaderControlChars(value).trim();
    return sanitized.length > 0 ? sanitized : undefined;
  })
  .optional();

/**
 * Parses an optional rendered sender (`sendFrom`) value, stripping ASCII control characters,
 * trimming whitespace, and returning `undefined` when empty or retaining unresolved placeholders.
 */
export const optionalSendFromGuard = z
  .string()
  .transform((value) => {
    const sanitized = stripHeaderControlChars(value).trim();
    return sanitized.length > 0 && !hasUnresolvedHandlebar(sanitized) ? sanitized : undefined;
  })
  .optional();

/**
 * Parses an optional rendered RFC 5322 mailbox (`email`, `Name <email>`, or `email (Name)`).
 * Returns `undefined` when the rendered value is empty, retains unresolved placeholders, or is
 * not a valid email address.
 */
export const optionalMailboxGuard = z
  .string()
  .transform((value) => parseMailbox(value))
  .optional();

/**
 * Parses an optional rendered RFC 5322 mailbox or mailbox list header (such as `Reply-To`) for
 * providers that validate addresses themselves (preserving unquoted comma names, comments,
 * comma-separated lists, `localhost`, and non-ASCII addresses). Returns `undefined` when empty,
 * missing `@`, or retaining unresolved placeholders.
 */
export const optionalMailboxListGuard = z
  .string()
  .transform((value) => {
    const sanitized = stripHeaderControlChars(value).trim();
    return sanitized.includes('@') && !hasUnresolvedHandlebar(sanitized) ? sanitized : undefined;
  })
  .optional();

export type RenderedEmailTemplate = {
  subject: string;
  content: string;
  contentType?: 'text/html' | 'text/plain';
  replyTo?: EmailMailbox;
  sendFrom?: string;
};

export const renderedEmailTemplateGuard = z.object({
  subject: z.string(),
  content: z.string(),
  contentType: z.union([z.literal('text/html'), z.literal('text/plain')]).optional(),
  replyTo: optionalMailboxGuard,
  sendFrom: optionalSendFromGuard,
}) satisfies z.ZodType<RenderedEmailTemplate, z.ZodTypeDef, unknown>;

export type RenderTemplateOptions = {
  /**
   * Top-level fields whose substituted payload values are HTML-escaped (context-aware, see
   * {@link replaceSendMessageHandlebars}). Use it for fields that are sent as HTML bodies, and
   * never for plaintext bodies or header fields.
   */
  escapeHtmlFields?: readonly string[];
};

/**
 * Interpolate all top-level string fields of a template object with `payload` via
 * {@link replaceSendMessageHandlebars}, then parse and normalize the rendered object with
 * `guard`.
 *
 * - The `subject` field is always rendered with {@link replaceSendMessageSubjectHandlebars}, so
 *   ASCII control characters cannot inject SMTP headers.
 * - Fields listed in `escapeHtmlFields` have their substituted values HTML-escaped.
 *
 * Validating after interpolation ensures optional fields that render to empty strings,
 * whitespace, or invalid formats resolve to `undefined` instead of leaking into provider
 * requests.
 */
export const renderTemplate = <Output>(
  template: Record<string, unknown>,
  payload: SendMessagePayload,
  guard: ZodType<Output, ZodTypeDef, unknown>,
  { escapeHtmlFields = [] }: RenderTemplateOptions = {}
): Output => {
  const interpolated = Object.fromEntries(
    Object.entries(template).map(([key, value]) => {
      if (typeof value !== 'string') {
        return [key, value];
      }

      if (key === 'subject') {
        return [key, replaceSendMessageSubjectHandlebars(value, payload)];
      }

      return [
        key,
        replaceSendMessageHandlebars(value, payload, {
          escapeHtml: escapeHtmlFields.includes(key),
        }),
      ];
    })
  );

  return guard.parse(interpolated);
};

/**
 * Render an {@link EmailTemplateDetails} (or compatible connector template) with `payload`
 * in a single call: interpolates all template fields first, then validates and normalizes
 * optional fields (`replyTo`, `sendFrom`) so empty or invalid rendered values resolve to
 * `undefined`.
 *
 * Payload values substituted into `content` are HTML-escaped unless the template's
 * `contentType` is `text/plain`; pass `htmlContent: true` when the connector always sends
 * `content` as an HTML body regardless of `contentType`. The subject has ASCII control characters
 * stripped.
 */
export const renderEmailTemplate = (
  template: Pick<EmailTemplateDetails, 'subject' | 'content'> & Partial<EmailTemplateDetails>,
  payload: SendMessagePayload,
  { htmlContent = template.contentType !== 'text/plain' }: { htmlContent?: boolean } = {}
): RenderedEmailTemplate =>
  renderTemplate(template, payload, renderedEmailTemplateGuard, {
    escapeHtmlFields: htmlContent ? ['content'] : [],
  });
