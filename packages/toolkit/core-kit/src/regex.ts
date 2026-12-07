/**
 * Validates a full email address. Accepts exactly the same strings as the former
 * `/^\S+@\S+\.\S+$/`: no whitespace; an `@` with at least one character before it; and, after it,
 * a `.` with at least one character between the `@` and the dot, and at least one character after
 * it.
 *
 * The pattern is written for linear-time matching: it anchors on the first `@` after the first
 * character and on the first `.` after the domain's first character, and each quantifier is
 * followed by a delimiter it cannot consume. The former pattern let `\S+` consume an unbounded
 * suffix and then backtracked one character at a time, so an anonymous 100 kB identifier blocked
 * the event loop for seconds (ReDoS).
 */
export const emailRegEx = /^\S[^\s@]*@\S[^\s.]*\.\S+$/;
/** Validates full email address or email domain. */
export const emailOrEmailDomainRegEx =
  /^(?:[^\s@]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+|@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$(?![\s\S])/u;
export const phoneRegEx = /^\d+$/;
export const phoneInputRegEx = /^\+?[\d-( )]+$/;
export const usernameRegEx = /^[A-Z_a-z]\w*$/;
export const webRedirectUriProtocolRegEx = /^https?:$/;
export const mobileUriSchemeProtocolRegEx = /^(?!http(s)?:)[a-z][\d+_a-z-]*(\.[\d+_a-z-]+)*:$/;
export const hexColorRegEx = /^#[\da-f]{3}([\da-f]{3})?$/i;
export const dateRegEx = /^\d{4}(-\d{2}){2}$/;
export const noSpaceRegEx = /^\S+$/;
/** Full domain that consists of at least 3 parts, e.g. foo.bar.com or example-foo.bar.com */
export const domainRegEx =
  /^[\dA-Za-z](?:[\dA-Za-z-]*[\dA-Za-z])?(?:\.[\dA-Za-z](?:[\dA-Za-z-]*[\dA-Za-z])?){2,}$/;
export const numberAndAlphabetRegEx = /^[\dA-Za-z]+$/;

/**
 * Custom tenant ID validation rules.
 * Used when creating tenants with custom IDs in private cloud regions.
 */

/**
 * Maximum length for custom tenant ID. Set to 36 so a canonical UUID fits. Cloud derives admin
 * tenant IDs such as `m-<tenantId>` and `t-<tenantId>` from it, which then reach 38 characters —
 * within the 64-character ID columns.
 */
export const customTenantIdMaxLength = 36;

/** Pattern for custom tenant ID: lowercase letters, numbers, and hyphens only */
export const customTenantIdRegEx = /^[\da-z-]+$/;

/**
 * Validates a custom tenant ID format.
 * @returns `true` if valid, `false` otherwise
 */
export const isValidCustomTenantId = (id: string): boolean => {
  return id.length <= customTenantIdMaxLength && customTenantIdRegEx.test(id);
};
