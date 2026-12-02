/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license Copyright 2026 CharOfString <root@charofstring.cc>
 */
import { createHash } from 'node:crypto';
import type { ProviderAccount } from '@google/gemini-cli-core';
import { providerBillingPolicy } from './providerBillingPolicy.js';

type Money = { amount: number; unit: string };
export interface ProviderBilling {
  status: 'available' | 'unsupported' | 'unavailable';
  scope: 'apiKey' | 'account';
  official: boolean;
  providerId?: string;
  quotas?: Array<{
    id: string;
    usedPercent: number;
    window: '5h' | 'week' | 'month';
  }>;
  used?: Money;
  remaining?: Money;
  source?: string;
}
type Json = Record<string, unknown>;
function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const object = (value: unknown): Json => (isObject(value) ? value : {});
const number = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
};

// Provider-defined credits and symbols are valid units as well as ISO currencies.
function billingUnit(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const unit = value.trim();
  return unit.length > 0 && unit.length <= 64 ? unit : undefined;
}

async function read(url: string, key?: string, rawAuthorization = false) {
  try {
    const response = await fetch(url, {
      headers: key
        ? { Authorization: rawAuthorization ? key : `Bearer ${key}` }
        : {},
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const data: unknown = await response.json().catch(() => null);
    return { status: response.status, data: object(data) };
  } catch {
    return { status: 0, data: {} as Json };
  }
}

/** Read provider-account usage/balance independently of conversation charges. */
async function readProviderBilling(
  account: ProviderAccount,
  key: string,
): Promise<Omit<ProviderBilling, 'official' | 'providerId'>> {
  const policy = providerBillingPolicy(account);
  const origin = new URL(account.baseUrl).origin;
  if (origin === 'https://api.deepseek.com') {
    const result = await read(origin + '/user/balance', key);
    const balances = result.data['balance_infos'];
    const entries = Array.isArray(balances)
      ? balances
          .map(object)
          .filter((entry) => number(entry['total_balance']) !== undefined)
      : [];
    const balance =
      entries.find((entry) => entry['currency'] === 'CNY') ?? entries[0] ?? {};
    const amount = number(balance['total_balance']);
    const unit = balance['currency'];
    return result.status === 200 &&
      amount !== undefined &&
      typeof unit === 'string' &&
      /^[A-Z]{3}$/.test(unit)
      ? {
          status: 'available',
          scope: 'account',
          remaining: { amount, unit },
          source: '/user/balance',
        }
      : { status: 'unavailable', scope: 'account' };
  }

  if (policy.providerId === 'moonshot') {
    const result = await read(origin + '/v1/users/me/balance', key);
    const amount = number(object(result.data['data'])['available_balance']);
    return result.status === 200 &&
      result.data['status'] !== false &&
      result.data['code'] === 0 &&
      amount !== undefined
      ? {
          status: 'available',
          scope: 'account',
          remaining: {
            amount,
            unit: origin === 'https://api.moonshot.cn' ? 'CNY' : 'USD',
          },
          source: '/v1/users/me/balance',
        }
      : { status: 'unavailable', scope: 'account' };
  }
  if (policy.providerId === 'minimax') {
    // MiniMax-AI/cli selects account balance for pay-as-you-go sk-api- keys.
    // Its balance response does not declare a currency: keep that unit unspecified.
    const source = key.startsWith('sk-api-')
      ? '/account/query_balance'
      : '/v1/token_plan/remains';
    const result = await read(origin + source, key);
    const base = object(result.data['base_resp']);
    if (
      result.status !== 200 ||
      (base['status_code'] !== undefined && base['status_code'] !== 0)
    )
      return { status: 'unavailable', scope: 'account' };
    const amount = number(result.data['available_amount']);
    if (source === '/account/query_balance')
      return amount !== undefined
        ? {
            status: 'available',
            scope: 'account',
            source,
            remaining: {
              amount,
              unit: billingUnit(result.data['currency']) ?? '',
            },
          }
        : { status: 'unavailable', scope: 'account' };
    const models = result.data['model_remains'];
    const entries = Array.isArray(models) ? models.map(object) : [];
    const selected =
      entries.find((row) => row['model_name'] === account.model) ??
      entries.find((row) => row['model_name'] === 'general') ??
      entries.find((row) => {
        const name = row['model_name'];
        return typeof name === 'string' && /^MiniMax-M/i.test(name);
      });
    const quotas: NonNullable<ProviderBilling['quotas']> = [];
    if (selected)
      for (const [prefix, window] of [
        ['current_interval', '5h'],
        ['current_weekly', 'week'],
      ] as const) {
        const remaining = number(selected[prefix + '_remaining_percent']);
        if (
          selected[prefix + '_status'] !== 3 &&
          remaining !== undefined &&
          remaining >= 0 &&
          remaining <= 100
        )
          quotas.push({ id: prefix, window, usedPercent: 100 - remaining });
      }
    return quotas.length
      ? { status: 'available', scope: 'account', source, quotas }
      : { status: 'unavailable', scope: 'account' };
  }
  if (
    (policy.providerId === 'zai' || policy.providerId === 'bigmodel') &&
    policy.query === 'quota'
  ) {
    const result = await read(
      origin + '/api/monitor/usage/quota/limit',
      key,
      true,
    );
    const data = object(result.data['data']);
    const limits = data['limits'];
    const quotas: NonNullable<ProviderBilling['quotas']> = [];
    if (
      result.status === 200 &&
      result.data['success'] === true &&
      Array.isArray(limits)
    )
      for (const item of limits) {
        const row = object(item);
        const id = row['type'];
        const percent = number(row['percentage']);
        if (
          typeof id === 'string' &&
          ['TOKENS_LIMIT', 'TIME_LIMIT'].includes(id) &&
          percent !== undefined &&
          percent >= 0 &&
          percent <= 100
        )
          quotas.push({
            id,
            usedPercent: percent,
            window: id === 'TOKENS_LIMIT' ? '5h' : 'month',
          });
      }
    return quotas.length
      ? {
          status: 'available',
          scope: 'account',
          quotas,
          source: '/api/monitor/usage/quota/limit',
        }
      : { status: 'unavailable', scope: 'account' };
  }
  if (policy.official) return { status: 'unsupported', scope: 'account' };

  const [status, token] = await Promise.all([
    read(origin + '/api/status'),
    read(origin + '/api/usage/token/', key),
  ]);
  const config = object(status.data['data']);
  const usage = object(token.data['data']);
  const quota = number(config['quota_per_unit']);
  const display = config['quota_display_type'];
  const multiplier =
    display === 'CNY'
      ? number(config['usd_exchange_rate'])
      : display === 'CUSTOM'
        ? number(config['custom_currency_exchange_rate'])
        : display === 'USD'
          ? 1
          : undefined;
  const unit = billingUnit(
    display === 'CUSTOM' ? config['custom_currency_symbol'] : display,
  );
  const used = number(usage['total_used']);
  if (
    token.status === 200 &&
    token.data['code'] !== false &&
    token.data['success'] !== false &&
    quota !== undefined &&
    quota > 0 &&
    multiplier !== undefined &&
    multiplier >= 0 &&
    unit !== undefined &&
    used !== undefined &&
    used >= 0
  ) {
    const available = number(usage['total_available']);
    return {
      status: 'available',
      scope: 'apiKey',
      source: '/api/usage/token/',
      used: { amount: (used / quota) * multiplier, unit },
      ...(usage['unlimited_quota'] !== true && available !== undefined
        ? { remaining: { amount: (available / quota) * multiplier, unit } }
        : {}),
    };
  }
  const dashboard = await read(origin + '/v1/dashboard/billing/usage', key);
  const cents = number(dashboard.data['total_usage']);
  if (
    dashboard.status === 200 &&
    dashboard.data['object'] === 'list' &&
    cents !== undefined &&
    cents >= 0
  ) {
    // New API can expose CNY, custom credits, or tokens through this nominally
    // USD-compatible route. An absent currency remains an unspecified provider unit.
    const unit = billingUnit(dashboard.data['currency']) ?? '';
    return {
      status: 'available',
      scope: 'account',
      used: { amount: cents / 100, unit },
      source: '/v1/dashboard/billing/usage',
    };
  }
  return {
    status: [token.status, dashboard.status].some(
      (code) => code === 0 || code === 401 || code === 403 || code >= 500,
    )
      ? 'unavailable'
      : 'unsupported',
    scope: 'account',
  };
}

const cache = new Map<string, { expires: number; value: ProviderBilling }>();
const pending = new Map<string, Promise<ProviderBilling>>();
export async function fetchProviderBilling(
  account: ProviderAccount,
  key: string,
): Promise<ProviderBilling> {
  const identity =
    account.id +
    account.baseUrl +
    createHash('sha256').update(key).digest('hex');
  const cached = cache.get(identity);
  if (cached && cached.expires > Date.now())
    return structuredClone(cached.value);
  let request = pending.get(identity);
  if (!request) {
    request = readProviderBilling(account, key)
      .then((result) => {
        const policy = providerBillingPolicy(account);
        const value: ProviderBilling = {
          ...result,
          official: policy.official,
          providerId: policy.providerId,
        };
        cache.set(identity, { expires: Date.now() + 30_000, value });
        return value;
      })
      .finally(() => pending.delete(identity));
    pending.set(identity, request);
  }
  return structuredClone(await request);
}
