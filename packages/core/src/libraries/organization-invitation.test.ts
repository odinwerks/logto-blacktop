import { ConnectorType, TemplateType } from '@logto/connector-kit';
import { SentinelActivityAction } from '@logto/schemas';
import { sha256 } from 'hash-wasm';

import type { ConnectorLibrary } from '#src/libraries/connector.js';
import type Queries from '#src/tenants/Queries.js';

import { OrganizationInvitationLibrary } from './organization-invitation.js';

const { jest } = import.meta;

describe('OrganizationInvitationLibrary.sendEmail', () => {
  it('forwards the supplied IP to the message rate guard and connector', async () => {
    const ip = '203.0.113.7';
    const to = 'invitee@example.com';
    const sendMessage = jest.fn(async () => undefined);
    const getMessageConnector = jest.fn(async () => ({ sendMessage }));
    const insertActivity = jest.fn(async () => undefined);
    const queries = {
      sentinelActivities: {
        countActivities: jest.fn(async () => 0),
        insertActivity,
      },
      logtoConfigs: {
        getMessageRateLimitOverride: jest.fn(async () => null),
      },
    } as unknown as Queries;
    const connector = { getMessageConnector } as unknown as ConnectorLibrary;
    const library = new OrganizationInvitationLibrary('tenant-id', queries, connector);

    await library.sendEmail(to, {} as never, ip);

    expect(getMessageConnector).toHaveBeenCalledWith(ConnectorType.Email);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to,
        type: TemplateType.OrganizationInvitation,
        ip,
        payload: expect.objectContaining({ email: to, ip }),
      })
    );
    expect(insertActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        targetHash: await sha256(`message-send:ip:${SentinelActivityAction.MessageSend}:${ip}`),
      })
    );
  });
});
