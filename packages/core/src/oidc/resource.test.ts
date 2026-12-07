import { ReservedResource } from '@logto/core-kit';
import {
  accountCenterApplicationId,
  Applications,
  demoAppApplicationId,
  deviceDemoAppApplicationId,
  type Application,
} from '@logto/schemas';

import { mockApplication } from '#src/__mocks__/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import type Libraries from '#src/tenants/Libraries.js';
import { MockQueries } from '#src/test-utils/tenant.js';

import {
  findResourceScopes,
  isThirdPartyApplication,
  resolveIsThirdPartyApplication,
} from './resource.js';

const { jest } = import.meta;

describe('isThirdPartyApplication()', () => {
  const findApplicationById = jest.fn(async (): Promise<Application> => mockApplication);
  const queries = new MockQueries({ applications: { findApplicationById } });

  afterEach(() => {
    findApplicationById.mockClear();
  });

  it.each([demoAppApplicationId, accountCenterApplicationId, deviceDemoAppApplicationId])(
    'should treat the built-in client %s as first-party without a database lookup',
    async (applicationId) => {
      await expect(isThirdPartyApplication(queries, applicationId)).resolves.toBe(false);
      expect(findApplicationById).not.toHaveBeenCalled();
    }
  );

  it('should return the stored flag for a registered application', async () => {
    findApplicationById.mockResolvedValueOnce({ ...mockApplication, isThirdParty: true });
    await expect(isThirdPartyApplication(queries, mockApplication.id)).resolves.toBe(true);

    findApplicationById.mockResolvedValueOnce({ ...mockApplication, isThirdParty: false });
    await expect(isThirdPartyApplication(queries, mockApplication.id)).resolves.toBe(false);
  });

  it('should treat a CIMD client identifier as third-party without a database lookup', async () => {
    await expect(
      isThirdPartyApplication(queries, 'https://client.example.com/metadata.json')
    ).resolves.toBe(true);
    expect(findApplicationById).not.toHaveBeenCalled();
  });

  it('should fail closed to third-party when the application cannot be resolved', async () => {
    findApplicationById.mockRejectedValueOnce(new Error('not found'));
    await expect(isThirdPartyApplication(queries, 'deleted_application_id')).resolves.toBe(true);
  });
});

describe('resolveIsThirdPartyApplication()', () => {
  const findApplicationById = jest.fn(async (): Promise<Application> => mockApplication);
  const queries = new MockQueries({ applications: { findApplicationById } });

  afterEach(() => {
    findApplicationById.mockClear();
  });

  it.each([demoAppApplicationId, accountCenterApplicationId, deviceDemoAppApplicationId])(
    'should treat the built-in client %s as first-party without a database lookup',
    async (applicationId) => {
      await expect(resolveIsThirdPartyApplication(queries, applicationId)).resolves.toBe(false);
      expect(findApplicationById).not.toHaveBeenCalled();
    }
  );

  it('should treat a CIMD client identifier as third-party without a database lookup', async () => {
    await expect(
      resolveIsThirdPartyApplication(queries, 'https://client.example.com/metadata.json')
    ).resolves.toBe(true);
    expect(findApplicationById).not.toHaveBeenCalled();
  });

  it('should return the stored flag for a registered application', async () => {
    findApplicationById.mockResolvedValueOnce({ ...mockApplication, isThirdParty: true });
    await expect(resolveIsThirdPartyApplication(queries, mockApplication.id)).resolves.toBe(true);

    findApplicationById.mockResolvedValueOnce({ ...mockApplication, isThirdParty: false });
    await expect(resolveIsThirdPartyApplication(queries, mockApplication.id)).resolves.toBe(false);
  });

  it('should return undefined when the application does not exist', async () => {
    findApplicationById.mockRejectedValueOnce(
      new RequestError({
        code: 'entity.not_exists_with_id',
        name: Applications.table,
        id: 'deleted_application_id',
        status: 404,
      })
    );

    await expect(
      resolveIsThirdPartyApplication(queries, 'deleted_application_id')
    ).resolves.toBeUndefined();
  });

  /** A transient failure must stay distinguishable from a client that genuinely does not exist. */
  it('should rethrow an unexpected lookup failure', async () => {
    const error = new Error('connection terminated unexpectedly');
    findApplicationById.mockRejectedValueOnce(error);

    await expect(resolveIsThirdPartyApplication(queries, mockApplication.id)).rejects.toBe(error);
  });
});

/** A `Libraries` stand-in exposing only the member the reserved organization resource reads. */
const buildLibraries = (findUserOrganizationScopes: jest.Mock) =>
  ({ users: { findUserOrganizationScopes } }) as unknown as Libraries;

describe('findResourceScopes() for the reserved organization resource', () => {
  const userId = 'user_1';
  const applicationId = 'application_1';
  const organizationId = 'organization_1';
  const organizationScopes = [
    { tenantId: 'fake_tenant', id: 'scope_1', name: 'read', description: null },
  ];

  it.each([true, false])(
    'resolves user scopes from organization role assignments (findFromOrganizations: %s)',
    async (findFromOrganizations) => {
      const findUserOrganizationScopes = jest.fn().mockResolvedValue(organizationScopes);
      const queries = new MockQueries();
      const findAll = jest.spyOn(queries.organizations.scopes, 'findAll');

      await expect(
        findResourceScopes({
          queries,
          libraries: buildLibraries(findUserOrganizationScopes),
          indicator: ReservedResource.Organization,
          findFromOrganizations,
          userId,
          applicationId,
          organizationId,
        })
      ).resolves.toEqual(organizationScopes);

      expect(findUserOrganizationScopes).toHaveBeenCalledWith(userId, organizationId);
      // The tenant-wide scope list is not a grant: it must never be used to resolve this resource.
      expect(findAll).not.toHaveBeenCalled();
    }
  );

  it('resolves user scopes across all organizations when no organization is specified', async () => {
    const findUserOrganizationScopes = jest.fn().mockResolvedValue(organizationScopes);

    await expect(
      findResourceScopes({
        queries: new MockQueries(),
        libraries: buildLibraries(findUserOrganizationScopes),
        indicator: ReservedResource.Organization,
        findFromOrganizations: true,
        userId,
      })
    ).resolves.toEqual(organizationScopes);

    expect(findUserOrganizationScopes).toHaveBeenCalledWith(userId, undefined);
  });

  it('resolves no scopes for a user without organization roles', async () => {
    await expect(
      findResourceScopes({
        queries: new MockQueries(),
        libraries: buildLibraries(jest.fn().mockResolvedValue([])),
        indicator: ReservedResource.Organization,
        findFromOrganizations: true,
        userId,
        organizationId,
      })
    ).resolves.toEqual([]);
  });

  it('resolves application scopes from its roles in the requested organization', async () => {
    const queries = new MockQueries();
    const getApplicationScopes = jest
      .spyOn(queries.organizations.relations.appsRoles, 'getApplicationScopes')
      .mockResolvedValue(organizationScopes);

    await expect(
      findResourceScopes({
        queries,
        libraries: buildLibraries(jest.fn()),
        indicator: ReservedResource.Organization,
        findFromOrganizations: true,
        applicationId,
        organizationId,
      })
    ).resolves.toEqual(organizationScopes);

    expect(getApplicationScopes).toHaveBeenCalledWith(organizationId, applicationId);
  });

  it('resolves no scopes for a subject-less or organization-less request', async () => {
    const queries = new MockQueries();
    const getApplicationScopes = jest.spyOn(
      queries.organizations.relations.appsRoles,
      'getApplicationScopes'
    );
    const findAll = jest.spyOn(queries.organizations.scopes, 'findAll');

    await expect(
      findResourceScopes({
        queries,
        libraries: buildLibraries(jest.fn()),
        indicator: ReservedResource.Organization,
        findFromOrganizations: true,
        applicationId,
      })
    ).resolves.toEqual([]);

    await expect(
      findResourceScopes({
        queries,
        libraries: buildLibraries(jest.fn()),
        indicator: ReservedResource.Organization,
        findFromOrganizations: true,
      })
    ).resolves.toEqual([]);

    expect(getApplicationScopes).not.toHaveBeenCalled();
    expect(findAll).not.toHaveBeenCalled();
  });
});
