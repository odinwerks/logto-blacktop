import { getTrustedClientIp } from './client-ip.js';

describe('getTrustedClientIp', () => {
  const request = {
    ip: '198.51.100.1',
    ips: ['198.51.100.1', '203.0.113.7'],
    socket: { remoteAddress: '10.0.0.2' },
  };

  it('uses the rightmost forwarded hop when proxy headers are trusted', () => {
    expect(getTrustedClientIp(request)).toBe('203.0.113.7');
  });

  it('uses the socket peer when Koa exposes no forwarded chain because proxy mode is off', () => {
    expect(getTrustedClientIp({ ...request, ips: [] })).toBe('10.0.0.2');
  });

  it('uses the socket peer when the forwarded chain is absent', () => {
    expect(getTrustedClientIp({ socket: { remoteAddress: '10.0.0.2' } })).toBe('10.0.0.2');
  });

  it('does not fall back to an earlier client-supplied hop when the rightmost value is invalid', () => {
    expect(getTrustedClientIp({ ...request, ips: ['203.0.113.7', 'not-an-ip'] })).toBe('10.0.0.2');
  });

  it('supports non-HTTP callers that only expose Koa-resolved ip metadata', () => {
    expect(getTrustedClientIp({ ip: '203.0.113.7' })).toBe('203.0.113.7');
  });
});
