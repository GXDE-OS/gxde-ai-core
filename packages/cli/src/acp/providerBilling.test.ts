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
      vi.fn().mockImplementation((url: string) =>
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
  it.each([
    ['https://api.moonshot.cn/v1', 'CNY'],
    ['https://api.moonshot.ai/v1', 'USD'],
  ])('reads the official Kimi balance at %s', async (baseUrl, unit) => {
    const mock = vi
      .fn()
      .mockResolvedValue(
        response({ code: 0, status: true, data: { available_balance: '0' } }),
      );
    vi.stubGlobal('fetch', mock);
    expect(
      await fetchProviderBilling({ ...account, id: unit, baseUrl }, 'fake-key'),
    ).toMatchObject({
      official: true,
      providerId: 'moonshot',
      remaining: { amount: 0, unit },
    });
    expect(mock.mock.calls[0][0]).toBe(
      new URL(baseUrl).origin + '/v1/users/me/balance',
    );
  });
  it.each([
    'https://api.mistral.ai/v1',
    'https://api.openai.com/v1',
    'https://api.z.ai/api/paas/v4',
  ])(
    'does not probe unrelated billing routes for official endpoint %s',
    async (baseUrl) => {
      const mock = vi.fn();
      vi.stubGlobal('fetch', mock);
      expect(
        await fetchProviderBilling({ ...account, baseUrl }, 'fake-key'),
      ).toMatchObject({ official: true, status: 'unsupported' });
      expect(mock).not.toHaveBeenCalled();
    },
  );
  it('reads MiniMax pay-as-you-go balance without inventing a currency', async () => {
    const mock = vi
      .fn()
      .mockResolvedValue(
        response({ available_amount: '1.25', base_resp: { status_code: 0 } }),
      );
    vi.stubGlobal('fetch', mock);
    const result = await fetchProviderBilling(
      { ...account, id: 'minimax-payg', baseUrl: 'https://api.minimax.io/v1' },
      'sk-api-fake',
    );
    expect(result).toMatchObject({
      official: true,
      remaining: { amount: 1.25, unit: '' },
    });
    expect(result.used).toBeUndefined();
    expect(mock.mock.calls[0][0]).toBe(
      'https://api.minimax.io/account/query_balance',
    );
  });
  it('keeps MiniMax subscription percentages separate from money and ignores unlimited buckets', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({
          base_resp: { status_code: 0 },
          model_remains: [
            {
              model_name: 'general',
              current_interval_remaining_percent: 75,
              current_interval_status: 1,
              current_weekly_status: 3,
              current_weekly_remaining_percent: 100,
            },
          ],
        }),
      ),
    );
    const result = await fetchProviderBilling(
      { ...account, id: 'minimax-plan', baseUrl: 'https://api.minimax.io/v1' },
      'fake-plan-key',
    );
    expect(result).toMatchObject({
      official: true,
      quotas: [{ id: 'current_interval', window: '5h', usedPercent: 25 }],
    });
    expect(result.quotas).toHaveLength(1);
    expect(result.used).toBeUndefined();
    expect(result.remaining).toBeUndefined();
  });
  it('queries Z.ai plan quotas using the official plugin authentication convention', async () => {
    const mock = vi.fn().mockResolvedValue(
      response({
        success: true,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', percentage: 35 },
            { type: 'TIME_LIMIT', percentage: 20 },
          ],
        },
      }),
    );
    vi.stubGlobal('fetch', mock);
    const result = await fetchProviderBilling(
      { ...account, baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
      'fake-plan-key',
    );
    expect(result).toMatchObject({
      official: true,
      quotas: [
        { id: 'TOKENS_LIMIT', window: '5h', usedPercent: 35 },
        { id: 'TIME_LIMIT', window: 'month', usedPercent: 20 },
      ],
    });
    expect(mock.mock.calls[0][1].headers.Authorization).toBe('fake-plan-key');
    expect(result.used).toBeUndefined();
  });
});
