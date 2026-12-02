/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OfficialPricingService,
  officialPricing,
  parseDeepSeekPrices,
  parseMistralPrices,
} from './livePricing.js';
import { UsageLedger } from './usage.js';
import type { ProviderAccount } from '../providers/types.js';
const deepseek = readFileSync(
  new URL('./fixtures/deepseek-pricing.md', import.meta.url),
  'utf8',
);
const mistral = readFileSync(
  new URL('./fixtures/mistral-pricing.html', import.meta.url),
  'utf8',
);
const account: ProviderAccount = {
  id: 'test',
  name: 'Test',
  providerId: 'custom',
  protocol: 'openai',
  baseUrl: 'https://api.mistral.ai/v1',
  model: 'mistral-large-latest',
  models: [{ id: 'mistral-large-latest' }],
};
const peak = new Date('2026-12-01T02:00:00Z');
afterEach(() => vi.restoreAllMocks());

describe('official pricing sources', () => {
  it('decodes current structured Mistral tariffs and model IDs without evaluating scripts', () => {
    const catalog = parseMistralPrices(mistral);
    expect(catalog[account.model].standard).toEqual({
      currency: 'USD',
      input: 0.7,
      cachedRead: 0.07,
      output: 2.1,
    });
    expect(
      parseMistralPrices(mistral.replaceAll('0.7', '1.4'))[account.model]
        .standard.input,
    ).toBe(1.4);
    expect(() =>
      parseMistralPrices('<script>throw new Error("never run")</script>'),
    ).toThrow();
    expect(() =>
      parseMistralPrices(mistral.replaceAll('/M Tokens', '/1000 Pages')),
    ).toThrow();
  });
  it('reads DeepSeek time bands independently, including changed off-peak rates', () => {
    const catalog = parseDeepSeekPrices(deepseek);
    expect(catalog['deepseek-flash'].standard).toEqual({
      currency: 'CNY',
      input: 2,
      cachedRead: 0.04,
      output: 8,
    });
    expect(catalog['deepseek-v4-pro'].offPeak?.output).toBe(13.5);
    expect(catalog['deepseek-v4-flash']).toEqual(catalog['deepseek-flash']);
    expect(
      parseDeepSeekPrices(deepseek.replace(/\| 1元\s*\|/g, '| 0.8元 |'))[
        'deepseek-flash'
      ].offPeak?.input,
    ).toBe(0.8);
    expect(() =>
      parseDeepSeekPrices(deepseek.replace(/9:00\s*-\s*12:00/, '8:00 - 12:00')),
    ).toThrow();
    expect(() =>
      parseDeepSeekPrices(deepseek.replaceAll('百万 tokens', '千 tokens')),
    ).toThrow();
  });
  it('rejects malformed cache rates instead of substituting full input rates', () => {
    expect(() =>
      parseDeepSeekPrices(deepseek.replaceAll('0.04元', 'unknown')),
    ).toThrow();
    // The payload contains escaped JSON; replace only the numeric cache value.
    expect(() =>
      parseMistralPrices(mistral.replaceAll('0.07', '-1')),
    ).toThrow();
  });
  it('deduplicates refreshes, caches for five minutes and reads changed rates thereafter', async () => {
    let now = peak.getTime();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(mistral));
    const service = new OfficialPricingService({
      cacheDir: false,
      now: () => now,
      fetcher,
    });
    const results = await Promise.all([
      service.quote(account, account.model, peak),
      service.quote(account, account.model, peak),
    ]);
    expect(results[0]?.provenance).toMatchObject({
      origin: 'official',
      stale: false,
      retrievedAt: peak.toISOString(),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    expect(fetcher.mock.calls[0][1]?.headers).toBeUndefined();
    await service.quote(account, account.model, peak);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 301000;
    fetcher.mockImplementation(
      async () => new Response(mistral.replaceAll('0.7', '1.4')),
    );
    expect(
      (await service.quote(account, account.model, peak))?.rates.input,
    ).toBe(1.4);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('persists prices across processes and marks expired fallback prices with their original date', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'gxde-pricing-'));
    let now = peak.getTime();
    try {
      const first = new OfficialPricingService({
        cacheDir,
        now: () => now,
        fetcher: vi.fn<typeof fetch>().mockResolvedValue(new Response(mistral)),
      });
      await first.quote(account, account.model, peak);
      const offline = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error('offline'));
      const second = new OfficialPricingService({
        cacheDir,
        now: () => now,
        fetcher: offline,
      });
      expect(
        (await second.quote(account, account.model, peak))?.provenance.stale,
      ).toBe(false);
      expect(offline).not.toHaveBeenCalled();
      now += 301000;
      expect(
        (await second.quote(account, account.model, peak))?.provenance,
      ).toMatchObject({
        origin: 'cache',
        stale: true,
        retrievedAt: peak.toISOString(),
      });
      await second.quote(account, account.model, peak);
      expect(offline).toHaveBeenCalledTimes(1);
      await writeFile(path.join(cacheDir, 'mistral.json'), '{broken');
      const third = new OfficialPricingService({
        cacheDir,
        now: () => now,
        fetcher: offline,
      });
      expect(
        (await third.quote(account, account.model, peak))?.provenance,
      ).toMatchObject({ origin: 'builtin', stale: true, asOf: '2026-12-01' });
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
  it('rejects broken upstream data and preserves the last validated prices', async () => {
    let now = peak.getTime();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(mistral));
    const service = new OfficialPricingService({
      cacheDir: false,
      now: () => now,
      fetcher,
    });
    await service.quote(account, account.model, peak);
    now += 301000;
    fetcher.mockImplementation(
      async () => new Response('<html>maintenance</html>'),
    );
    const quote = await service.quote(account, account.model, peak);
    expect(quote?.rates.input).toBe(0.7);
    expect(quote?.provenance.stale).toBe(true);
  });
  it('does not revive a removed alias using a built-in price after a successful refresh', async () => {
    const service = new OfficialPricingService({
      cacheDir: false,
      fetcher: vi
        .fn<typeof fetch>()
        .mockImplementation(
          async () =>
            new Response(
              mistral.replaceAll('mistral-large-latest', 'mistral-new-latest'),
            ),
        ),
    });
    expect(await service.quote(account, account.model, peak)).toBeNull();
  });
  it('selects live DeepSeek peak, off-peak and holiday rates by request time', async () => {
    const service = new OfficialPricingService({
      cacheDir: false,
      fetcher: vi
        .fn<typeof fetch>()
        .mockImplementation(async () => new Response(deepseek)),
    });
    const ds = {
      ...account,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      models: [{ id: 'deepseek-flash' }],
    };
    expect((await service.quote(ds, ds.model, peak))?.rates.input).toBe(2);
    expect(
      (await service.quote(ds, ds.model, new Date('2026-12-01T05:00:00Z')))
        ?.rates.input,
    ).toBe(1);
    expect(
      (await service.quote(ds, ds.model, new Date('2027-01-01T02:00:00Z')))
        ?.rates.input,
    ).toBe(1);
  });
  it('preserves manual rates and does not fetch official prices for resellers', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const service = new OfficialPricingService({ cacheDir: false, fetcher });
    expect(
      await service.quote(
        { ...account, baseUrl: 'https://example.test' },
        account.model,
        peak,
      ),
    ).toBeNull();
    const rates = { currency: 'EUR', input: 1, output: 2 };
    expect(
      await service.quote(
        { ...account, models: [{ id: account.model, pricing: rates }] },
        account.model,
        peak,
      ),
    ).toEqual({ rates, provenance: { origin: 'configured', stale: false } });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('records the rates used once and prefers reported amounts without price lookup', async () => {
    const quote = vi.spyOn(officialPricing, 'quote').mockResolvedValue({
      rates: { currency: 'USD', input: 1, output: 2 },
      provenance: {
        origin: 'cache',
        retrievedAt: peak.toISOString(),
        stale: true,
      },
    });
    const ledger = new UsageLedger();
    const usage = { promptTokenCount: 1000, candidatesTokenCount: 100 };
    const first = await ledger.recordAsync(
      'one',
      account.model,
      usage,
      account,
      peak,
    );
    expect(first.charge).toMatchObject({
      amount: 0.0012,
      source: 'estimated',
      pricing: { input: 1, output: 2, origin: 'cache', stale: true },
    });
    quote.mockResolvedValue({
      rates: { currency: 'USD', input: 10, output: 20 },
      provenance: { origin: 'official', stale: false },
    });
    expect(
      await ledger.recordAsync('one', account.model, usage, account, peak),
    ).toEqual(first);
    await ledger.recordAsync(
      'two',
      account.model,
      { ...usage, requestCost: { amount: 0, currency: 'USD' } },
      account,
      peak,
    );
    expect(quote).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot().totals[0].amount).toBe(0.0012);
  });
});
