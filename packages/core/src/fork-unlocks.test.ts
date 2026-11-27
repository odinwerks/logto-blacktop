/**
 * Pins the fork's deliberate self-hosted deltas.
 *
 * Why this file exists: twice now, an upstream merge has silently re-gated a
 * Blacktop unlock. Upstream rewrites the same block with a new mechanism (for
 * example `isCloud` became a license entitlement), so the merge has no conflict
 * to flag and takes upstream's side. The behavioural tests in
 * `libraries/sign-in-experience/*.test.ts`, `routes/sign-in-experience/*.test.ts`
 * and `libraries/quota.test.ts` cover the same behaviour, but those files are
 * upstream-owned: a merge can replace them wholesale, taking the fork's test
 * edits with them.
 *
 * This file is fork-owned and path-unique, so a merge keeps it. It asserts the
 * shape of the unlock, not the whole feature. If it fails after a merge, the
 * merge re-gated something: re-apply the unlock, or change this test
 * deliberately and say why in the commit message.
 *
 * Unlocks pinned here:
 * - all self-hosted entitlements unlocked in `ossDefaultQuota`
 * - `assertLicenseGrants` resolves unconditionally for every entitlement
 * - self-hosted license usage telemetry & Cloud refresh disabled
 * - hiding the Logto branding, Custom UI CSP, and COOP on self-hosted
 * - no SAML application cap outside Cloud
 * - no admin-tenant JWT customizer gate
 */
import fs from 'node:fs';
import path from 'node:path';

import { type LicenseQuota, ossDefaultQuota } from '@logto/schemas';

import { isLicenseUsageReportingEnabled } from '#src/license/LicenseReader.js';
import { assertLicenseGrants } from '#src/routes-me/tenant-organization.js';

const read = (relativePath: string) =>
  fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');

describe('fork unlocks: self-hosted license entitlements and telemetry', () => {
  it('unlocks all self-hosted entitlements in ossDefaultQuota', () => {
    expect(ossDefaultQuota).toStrictEqual({
      hideLogtoBranding: true,
      bringYourUi: true,
      idpInitiatedSso: true,
      consoleCollaboration: true,
      mandatoryMfa: true,
      hostedEmail: false,
      samlApplicationsLimit: null,
    });
  });

  it('allows every license-gated feature unconditionally in assertLicenseGrants', async () => {
    for (const feature of Object.keys(ossDefaultQuota) as Array<keyof LicenseQuota>) {
      // eslint-disable-next-line no-await-in-loop
      await expect(assertLicenseGrants(feature)).resolves.toBeUndefined();
    }
  });

  it('disables self-hosted license usage reporting and Cloud license refresh', () => {
    expect(isLicenseUsageReportingEnabled()).toBe(false);
    const licenseReader = read('src/license/LicenseReader.ts');
    expect(licenseReader).not.toContain('this.#startRefresh(');
  });
});

describe('fork unlocks: self-hosted sign-in experience', () => {
  const library = read('src/libraries/sign-in-experience/index.ts');
  const routes = read('src/routes/sign-in-experience/index.ts');

  it('serves the saved hideLogtoBranding value without a license', () => {
    expect(library).toContain('const { hideLogtoBranding } = publicSignInExperience;');
    expect(library).not.toContain('isHideLogtoBrandingGrantedByLicense');
  });

  it('accepts hideLogtoBranding, customUiCsp, and crossOriginOpenerPolicy without a license or dev flag', () => {
    // The write path must not consult the self-hosted license or dev flag for any of these fields.
    expect(routes).not.toContain('licenseQuota.hideLogtoBranding');
    expect(routes).not.toContain('licenseQuota.bringYourUi');
    expect(routes).not.toContain('Hide Logto branding is not supported in this environment');
    expect(routes).not.toContain('Custom UI CSP configuration is not available');
    expect(routes).not.toContain('Cross-Origin-Opener-Policy configuration is not available');
  });
});

describe('fork unlocks: self-hosted quota', () => {
  const quota = read('src/libraries/quota.ts');

  it('enforces no tenant quota outside Cloud, including the SAML application cap', () => {
    expect(quota).not.toContain('assertSelfHostedSamlApplicationsLimit');
    expect(quota).not.toContain('application.saml.reach_oss_limit');
    // The license is the source of the cap; reading it here means the cap is back.
    expect(quota).not.toContain('getSelfHostedSubscription');
  });
});

describe('fork unlocks: admin tenant JWT customizer', () => {
  it('does not refuse a customizer for the admin tenant', () => {
    const source = read('src/routes/logto-config/jwt-customizer.ts');

    expect(source).not.toContain('can_not_create_for_admin_tenant');
  });
});
