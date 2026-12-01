/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license Copyright 2026 CharOfString <root@charofstring.cc>
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAccount } from '@google/gemini-cli-core';
import { fetchProviderBilling } from './providerBilling.js';
const account: ProviderAccount = {
  id: 'billing-test',
  name: 'Test',
  providerId: 'custom',
  protocol: 'anthropic',
  baseUrl: 'https://example.test',
  model: 'one',
  models: [{ id: 'one' }],
};
afterEach(() => vi.unstubAllGlobals());
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });
describe('provider billing query', () => {
  it.each([
    { unit: 'credits', rate: 0.25, quota: 1000 },
    { unit: '积分', rate: 2, quota: 20000 },
    { unit: '◇', rate: 0.01, quota: 500000 },
  ])(
    'uses custom unit $unit, exchange rate and quota scale and caches requests',
    async ({ unit, rate, quota }) => {
      const mock = vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith('/api/status')
            ? response({
                data: {
                  quota_display_type: 'CUSTOM',
                  custom_currency_symbol: unit,
                  custom_currency_exchange_rate: rate,
                  quota_per_unit: quota,
                },
              })
            : response({
                data: {
                  total_used: quota * 2,
                  total_available: -100,
                  unlimited_quota: true,
                },
              }),
        ),
      );
      vi.stubGlobal('fetch', mock);
      const result = await fetchProviderBilling(
        { ...account, id: unit },
        'fake-key',
      );
      expect(result).toMatchObject({
        status: 'available',
        scope: 'apiKey',
        used: { amount: rate * 2, unit },
      });
      expect(result.remaining).toBeUndefined();
      await fetchProviderBilling({ ...account, id: unit }, 'fake-key');
      expect(mock).toHaveBeenCalledTimes(2);
      expect(mock.mock.calls[0][1].redirect).toBe('error');
    },
  );
  it('keeps legacy dashboard units unspecified without a currency', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            url.endsWith('/billing/usage')
              ? response({ object: 'list', total_usage: 125 })
              : response({}, 404),
          ),
        ),
    );
    expect(
      await fetchProviderBilling({ ...account, id: 'legacy' }, 'fake-key'),
    ).toMatchObject({
      status: 'available',
      scope: 'account',
      used: { amount: 1.25, unit: '' },
    });
  });
  it('preserves an explicit non-ISO unit from dashboard billing', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            url.endsWith('/billing/usage')
              ? response({
                  object: 'list',
                  total_usage: 250,
                  currency: 'credits',
                })
              : response({}, 404),
          ),
        ),
    );
    expect(
      await fetchProviderBilling(
        { ...account, id: 'custom-dashboard' },
        'fake-key',
      ),
    ).toMatchObject({
      status: 'available',
      used: { amount: 2.5, unit: 'credits' },
    });
  });
  it('reads DeepSeek balance separately from incurred costs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({
          balance_infos: [{ currency: 'CNY', total_balance: '2.5' }],
        }),
      ),
    );
    const result = await fetchProviderBilling(
      { ...account, baseUrl: 'https://api.deepseek.com' },
      'fake-key',
    );
    expect(result).toMatchObject({
      status: 'available',
      remaining: { amount: 2.5, unit: 'CNY' },
    });
    expect(result.used).toBeUndefined();
  });
  it('handles unsupported and unauthorized endpoints without inventing amounts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({}, 404)));
    expect(
      (await fetchProviderBilling({ ...account, id: 'missing' }, 'fake-key'))
        .status,
    ).toBe('unsupported');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({}, 401)));
    expect(
      (
        await fetchProviderBilling(
          { ...account, id: 'unauthorized' },
          'fake-key',
        )
      ).status,
    ).toBe('unavailable');
  });
});
