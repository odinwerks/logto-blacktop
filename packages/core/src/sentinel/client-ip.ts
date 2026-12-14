import { isIP } from 'node:net';

export type ClientIpRequest = {
  /** Koa's resolved IP. Used only by non-HTTP callers without socket metadata. */
  readonly ip?: string;
  /**
   * Koa's parsed `X-Forwarded-For` chain, ordered from the original client to the nearest proxy.
   * Koa only populates this when `TRUST_PROXY_HEADER` enabled proxy mode for the app.
   */
  readonly ips?: readonly string[];
  readonly socket?: { readonly remoteAddress?: string };
};

/**
 * Resolve the client IP for security buckets without trusting the attacker-controlled leftmost
 * `X-Forwarded-For` entry. When proxy headers are enabled, the nearest trusted proxy appends the
 * address it observed to the rightmost end of the chain. An invalid or missing rightmost value falls
 * back to the direct socket peer rather than an earlier, client-supplied hop.
 *
 * `request.ip` is only a compatibility fallback for non-HTTP callers and test doubles that do not
 * expose socket metadata; real Koa requests always have a socket.
 */
export const getTrustedClientIp = (request: ClientIpRequest): string => {
  const remoteAddress = request.socket?.remoteAddress ?? '';
  const forwardedIp = request.ips?.at(-1);

  return forwardedIp && isIP(forwardedIp) !== 0 ? forwardedIp : remoteAddress || request.ip || '';
};
