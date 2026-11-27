import { ossDefaultQuota } from '@logto/schemas';
import { noop } from '@silverhand/essentials';

/**
 * Blacktop: self-hosted deployments unlock all features without fetching or checking a license.
 */
const useLicense = () => ({
  license: undefined,
  licenseQuota: ossDefaultQuota,
  isLoading: false,
  mutate: noop,
});

export default useLicense;
