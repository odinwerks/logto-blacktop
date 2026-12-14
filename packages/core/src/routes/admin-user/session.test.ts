import { SessionGrantRevokeTarget } from '@logto/schemas';
import { pickDefault } from '@logto/shared/esm';
import { Provider } from 'oidc-provider';
import Sinon from 'sinon';

import { mockUser } from '#src/__mocks__/index.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import type Libraries from '#src/tenants/Libraries.js';
import { MockTenant, type Partial2 } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const provider = new Provider('https://logto.test');
const revokeSessionAssociatedGrants = jest.fn(async () => {});
const mockedLibraries = {
  session: {
    revokeSessionAssociatedGrants,
  },
} satisfies Partial2<Libraries>;

const adminUserSessionRoutes = await pickDefault(import('./session.js'));

describe('admin user session routes', () => {
  const tenantContext = new MockTenant(provider, undefined, undefined, mockedLibraries);
  const sessionRequest = createRequester({
    middlewares: [koaI18next(), koaErrorHandler()],
    authedRoutes: adminUserSessionRoutes,
    tenantContext,
  });

  const stubSession = ({
    accountId = mockUser.id,
    authorizations = { client: { grantId: 'grant-id' } },
  }: {
    accountId?: string;
    authorizations?: Record<string, { grantId: string }>;
  } = {}) => {
    const destroy = jest.fn(async () => {});
    Sinon.stub(provider.Session, 'findByUid').resolves({
      accountId,
      authorizations,
      destroy,
    } as never);

    return destroy;
  };

  afterEach(() => {
    jest.clearAllMocks();
    Sinon.restore();
  });

  it('defaults session revocation to all associated grants', async () => {
    const destroy = stubSession();

    const response = await sessionRequest.delete('/users/foo/sessions/session-id');

    expect(response.status).toBe(204);
    expect(revokeSessionAssociatedGrants).toHaveBeenCalledWith({
      provider,
      authorizations: { client: { grantId: 'grant-id' } },
      target: SessionGrantRevokeTarget.All,
    });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(revokeSessionAssociatedGrants.mock.invocationCallOrder[0]!).toBeLessThan(
      destroy.mock.invocationCallOrder[0]!
    );
  });

  it('honors an explicit first-party grant revocation target', async () => {
    stubSession();

    const response = await sessionRequest
      .delete('/users/foo/sessions/session-id')
      .query({ revokeGrantsTarget: SessionGrantRevokeTarget.FirstParty });

    expect(response.status).toBe(204);
    expect(revokeSessionAssociatedGrants).toHaveBeenCalledWith({
      provider,
      authorizations: { client: { grantId: 'grant-id' } },
      target: SessionGrantRevokeTarget.FirstParty,
    });
  });

  it('rejects a session belonging to another account without revoking it', async () => {
    const destroy = stubSession({ accountId: 'other-user' });

    const response = await sessionRequest.delete('/users/foo/sessions/session-id');

    expect(response.status).toBe(404);
    expect(revokeSessionAssociatedGrants).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('returns 404 when the session does not exist', async () => {
    Sinon.stub(provider.Session, 'findByUid').resolves(undefined);

    const response = await sessionRequest.delete('/users/foo/sessions/session-id');

    expect(response.status).toBe(404);
    expect(revokeSessionAssociatedGrants).not.toHaveBeenCalled();
  });
});
