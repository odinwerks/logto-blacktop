/* eslint-disable @silverhand/fp/no-let, @silverhand/fp/no-mutation, complexity */

const htmlCharacterEscapes: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

const urlAttributeNames = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'background',
  'poster',
  'cite',
  'data',
  'srcset',
]);
const allowedUrlSchemes = new Set(['http', 'https', 'mailto', 'tel']);

export type HtmlContext = {
  state: 'text' | 'tag' | 'quoted' | 'unquoted';
  attribute: string;
  /** Whether only handlebars precede the substitution in the current attribute value. */
  atValueStart: boolean;
};

const isWhitespace = (character: string) => /\s/.test(character);

/** Determine which HTML context the template position `end` is in (text, tag, or attribute). */
export const getHtmlContext = (template: string, end: number): HtmlContext => {
  let state: 'text' | 'tag' | 'attributeName' | 'afterName' | 'beforeValue' | 'dq' | 'sq' | 'unq' =
    'text';
  let attribute = '';
  let valueStart = 0;

  for (let index = 0; index < end; index += 1) {
    const character = template.charAt(index);
    const next = template.charAt(index + 1);

    switch (state) {
      case 'text': {
        if (template.startsWith('<!--', index)) {
          const close = template.indexOf('-->', index + 4);
          index = close === -1 || close >= end ? end : close + 2;
        } else if (character === '<' && /[/a-z]/i.test(next)) {
          state = 'tag';
        }
        break;
      }
      case 'tag': {
        if (character === '>') {
          state = 'text';
        } else if (character !== '/' && !isWhitespace(character)) {
          state = 'attributeName';
          attribute = character.toLowerCase();
        }
        break;
      }
      case 'attributeName':
      case 'afterName': {
        if (character === '>') {
          state = 'text';
        } else if (character === '=') {
          state = 'beforeValue';
        } else if (isWhitespace(character)) {
          state = 'afterName';
        } else if (state === 'afterName') {
          state = 'attributeName';
          attribute = character.toLowerCase();
        } else if (character === '/') {
          state = 'tag';
        } else {
          attribute += character.toLowerCase();
        }
        break;
      }
      case 'beforeValue': {
        if (character === '>') {
          state = 'text';
        } else if (character === '"' || character === "'") {
          state = character === '"' ? 'dq' : 'sq';
          valueStart = index + 1;
        } else if (!isWhitespace(character)) {
          state = 'unq';
          valueStart = index;
        }
        break;
      }
      case 'dq':
      case 'sq': {
        if (character === (state === 'dq' ? '"' : "'")) {
          state = 'tag';
        }
        break;
      }
      case 'unq': {
        if (character === '>') {
          state = 'text';
        } else if (isWhitespace(character)) {
          state = 'tag';
        }
        break;
      }
    }
  }

  if (state === 'dq' || state === 'sq') {
    return {
      state: 'quoted',
      attribute,
      atValueStart: /^(?:{{[^}]*}})*$/.test(template.slice(valueStart, end)),
    };
  }

  if (state === 'unq') {
    return {
      state: 'unquoted',
      attribute,
      atValueStart: /^(?:{{[^}]*}})*$/.test(template.slice(valueStart, end)),
    };
  }

  if (state === 'beforeValue') {
    return { state: 'unquoted', attribute, atValueStart: true };
  }

  return { state: state === 'text' ? 'text' : 'tag', attribute, atValueStart: false };
};

const sanitizeUrl = (value: string): string => {
  // Browsers ignore whitespace and control characters inside a URL scheme.
  // eslint-disable-next-line no-control-regex
  const compact = value.replaceAll(/[\u0000-\u0020\u007F-\u009F]/g, '');
  const scheme = /^([^#/?]*?):/.exec(compact)?.[1]?.toLowerCase();

  return scheme !== undefined && !allowedUrlSchemes.has(scheme) ? '#' : value;
};

export const escapeHtmlCharacters = (value: string, context: HtmlContext): string => {
  if (context.state === 'tag') {
    // A value cannot safely become (part of) a tag or attribute name.
    return value.replaceAll(/[^\w-]/g, '');
  }

  const isUrlAttribute =
    context.state !== 'text' && context.atValueStart && urlAttributeNames.has(context.attribute);
  const safeValue = isUrlAttribute ? sanitizeUrl(value) : value;
  const escaped = safeValue.replaceAll(
    /["&'<>`]/g,
    (character) => htmlCharacterEscapes[character] ?? character
  );

  return context.state === 'unquoted'
    ? escaped.replaceAll(/[\s=]/g, (character) => `&#${character.codePointAt(0) ?? 32};`)
    : escaped;
};

/* eslint-enable @silverhand/fp/no-let, @silverhand/fp/no-mutation, complexity */
