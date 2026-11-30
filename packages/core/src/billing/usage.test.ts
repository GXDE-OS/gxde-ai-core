/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license Copyright 2026 CharOfString <root@charofstring.cc>
 */
import { describe, expect, it } from 'vitest';
import { UsageLedger } from './usage.js';
import type { ProviderAccount } from '../providers/types.js';

const account: ProviderAccount = {
  id: 'one',
  name: 'DeepSeek',
  providerId: 'deepseek',
  protocol: 'openai',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  models: [{ id: 'deepseek-flash' }],
};
const peak = new Date('2026-11-30T02:00:00Z');
const usage = {
  promptTokenCount: 1000,
  cachedContentTokenCount: 800,
  candidatesTokenCount: 100,
};

describe('unified usage ledger', () => {
  it('calculates DeepSeek usage with cache reads and peak/off-peak prices', () => {
    const ledger = new UsageLedger();
    expect(
      ledger.record('one', 'deepseek-flash', usage, account, peak).charge,
    ).toEqual({
      amount: 0.001232,
      currency: 'CNY',
      source: 'estimated',
    });
    expect(
      ledger.record(
        'two',
        'deepseek-flash',
        usage,
        account,
        new Date('2026-11-30T05:00:00Z'),
      ).charge?.amount,
    ).toBe(0.000616);
    expect(
      ledger.record(
        'holiday',
        'deepseek-flash',
        usage,
        account,
        new Date('2027-01-01T02:00:00Z'),
      ).charge?.amount,
    ).toBe(0.000616);
  });
  it('uses reported zero cost and does not duplicate an existing request', () => {
    const ledger = new UsageLedger();
    const record = { ...usage, requestCost: { amount: 0, currency: 'USD' } };
    ledger.record('one', 'deepseek-flash', record, account, peak);
    ledger.record('one', 'deepseek-flash', record, account, peak);
    expect(ledger.snapshot()).toMatchObject({
      requestCount: 1,
      unpricedRequests: 0,
      totals: [{ amount: 0, currency: 'USD', reported: 0, estimated: 0 }],
    });
  });
  it('keeps currencies separate and supports configured rates for any provider', () => {
    const ledger = new UsageLedger();
    ledger.record('one', 'deepseek-flash', usage, account, peak);
    const custom = {
      ...account,
      baseUrl: 'https://example.test',
      models: [
        { id: 'custom', pricing: { input: 10, output: 20, currency: 'USD' } },
      ],
    };
    ledger.record('two', 'custom', usage, custom, peak);
    expect(ledger.snapshot().totals.map((total) => total.currency)).toEqual([
      'CNY',
      'USD',
    ]);
    expect(ledger.snapshot().totals[1].amount).toBe(0.012);
  });
  it('keeps unpriced usage and does not apply official prices to a reseller', () => {
    const ledger = new UsageLedger();
    expect(
      ledger.record(
        'one',
        'deepseek-flash',
        usage,
        { ...account, baseUrl: 'https://example.test' },
        peak,
      ).charge,
    ).toBeUndefined();
    expect(ledger.snapshot().unpricedRequests).toBe(1);
  });
});
