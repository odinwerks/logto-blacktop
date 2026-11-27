import { ossDefaultQuota } from '@logto/schemas';
import { renderHook } from '@testing-library/react';
import useSWR from 'swr';

import useLicense from './use-license';

jest.mock('swr', () => jest.fn());

describe('useLicense', () => {
  it('returns unlocked OSS defaults without querying the license endpoint', () => {
    const { result } = renderHook(useLicense);

    expect(useSWR).not.toHaveBeenCalled();
    expect(result.current.license).toBeUndefined();
    expect(result.current.licenseQuota).toEqual(ossDefaultQuota);
    expect(result.current.isLoading).toBe(false);
    expect(typeof result.current.mutate).toBe('function');
  });
});
