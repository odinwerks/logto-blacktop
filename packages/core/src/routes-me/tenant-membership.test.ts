import { TenantScope, defaultTenantId, getTenantOrganizationId } from '@logto/schemas';
import { createMockUtils } from '@logto/shared/esm';

import type TenantContext from '#src/tenants/TenantContext.js';

const { jest } = import.meta;
const { mockEsm } = createMockUtils(jest);

const revokeUserSessionsAndGrants = jest.fn();
mockEsm('#src/libraries/session/revoke-user.js', () => ({ revokeUserSessionsAndGrants }));

const tenantOrganizationId = getTenantOrganizationId(defaultTenantId);

const getUserScopes = jest.fn();
const revokeConsoleAccess = jest.fn();

/** Runs the membership callback against a fake transaction, bypassing the database. */
const run = jest.fn(
  async (_tenant: unknown, callback: (membership: unknown) => Promise<unknown>): Promise<unknown> =>
    callback({
      organizations: { relations: { usersRoles: { getUserScopes } } },
      consoleAccess: { revoke: revokeConsoleAccess },
    })
);

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
const queries = {} as TenantContext['queries'];

const buildTenant = (id: string): Pick<TenantContext, 'id' | 'queries'> => ({ id, queries });

const sync = async (id: string, organizationId: string) =>
  syncTenantConsoleAccess(buildTenant(id), organizationId, 'user-id', run as never);

const { syncTenantConsoleAccess } = await import('./tenant-membership.js');

describe('syncTenantConsoleAccess', () => {
  beforeEach(() => {
    getUserScopes.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('revokes organization credentials outside the admin tenant without changing Console access', async () => {
    await sync(defaultTenantId, tenantOrganizationId);

    expect(run).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(queries, 'user-id');
  });

  it('revokes organization credentials for an organization other than the tenant one', async () => {
    await sync('admin', 'other-org');

    expect(run).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(queries, 'user-id');
  });

  it('keeps Console access while the member can write tenant data', async () => {
    getUserScopes.mockResolvedValue([
      { id: 'read-data', name: TenantScope.ReadData },
      { id: 'write-data', name: TenantScope.WriteData },
    ]);

    await sync('admin', tenantOrganizationId);

    expect(revokeConsoleAccess).not.toHaveBeenCalled();
    expect(revokeUserSessionsAndGrants).not.toHaveBeenCalled();
  });

  it('removes Console access and revokes credentials when the member is demoted to viewer', async () => {
    getUserScopes.mockResolvedValue([{ id: 'read-data', name: TenantScope.ReadData }]);

    await sync('admin', tenantOrganizationId);

    expect(getUserScopes).toHaveBeenCalledWith(tenantOrganizationId, 'user-id');
    expect(revokeConsoleAccess).toHaveBeenCalledWith('user-id');
    expect(revokeUserSessionsAndGrants).toHaveBeenCalledWith(queries, 'user-id');
  });
});
