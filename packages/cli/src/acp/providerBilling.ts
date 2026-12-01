/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license Copyright 2026 CharOfString <root@charofstring.cc>
 */
import { createHash } from 'node:crypto';
import type { ProviderAccount } from '@google/gemini-cli-core';

type Money = { amount: number; unit: string };
export interface ProviderBilling {
  status: 'available' | 'unsupported' | 'unavailable';
  scope: 'apiKey' | 'account';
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

async function read(url: string, key?: string) {
  try {
    const response = await fetch(url, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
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
): Promise<ProviderBilling> {
  const origin = new URL(account.baseUrl).origin;
  if (origin === 'https://api.deepseek.com') {
    const result = await read(origin + '/user/balance', key);
    const balances = result.data['balance_infos'];
    const balance = Array.isArray(balances) ? object(balances[0]) : {};
    const amount = number(balance['total_balance']);
    const unit = balance['currency'];
    return amount !== undefined &&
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
      .then((value) => {
        cache.set(identity, { expires: Date.now() + 30_000, value });
        return value;
      })
      .finally(() => pending.delete(identity));
    pending.set(identity, request);
  }
  return structuredClone(await request);
}
