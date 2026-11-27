import { LicenseKey } from '@logto/schemas';
import nock from 'nock';

import { EnvSet } from '#src/env-set/index.js';
import { buildLicensePayload, signLicenseKey } from '#src/test-utils/license.js';

import {
  collectLicenseUsage,
  findSystemByKey,
  installedAt,
  keyPair,
  pool,
  selfHostedLicenseServiceUrl,
  setUpReader,
  upsertSystem,
} from './LicenseReader.test-utils.js';

describe('LicenseReader refresh (Blacktop: disabled)', () => {
  const reader = setUpReader();

  it('never phones home to Cloud or collects usage when reading an installed license', async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60;
    const payload = buildLicensePayload({ iat: issuedAt, exp: issuedAt - 1 });
    const jwt = await signLicenseKey(payload, keyPair.privateKey);

    findSystemByKey.mockImplementation(async (key) => {
      if (key === LicenseKey.License) {
        return { value: { jwt, installedAt } };
      }
      if (key === LicenseKey.LicenseDeploymentId) {
        return { value: 'deployment_1' };
      }
      return null;
    });

    const cloudRequest = nock(EnvSet.values.cloudUrlSet.endpoint.origin)
      .post(`/api/self-hosted-licenses/${payload.licenseId}/refresh`)
      .reply(200, {});
    const productionRequest = nock(selfHostedLicenseServiceUrl.origin)
      .post(`/api/self-hosted-licenses/${payload.licenseId}/refresh`)
      .reply(200, {});

    const result = await reader.read(pool);
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });

    expect(result?.payload).toEqual(payload);
    expect(cloudRequest.isDone()).toBe(false);
    expect(productionRequest.isDone()).toBe(false);
    expect(collectLicenseUsage).not.toHaveBeenCalled();
    expect(upsertSystem).not.toHaveBeenCalled();
  });
});
