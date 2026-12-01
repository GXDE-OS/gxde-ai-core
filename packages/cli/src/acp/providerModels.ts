/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license
 */

import type { ProviderAccount, ProviderModel } from '@google/gemini-cli-core';

/** 供应商的 /models 接口统一 15 秒超时 */
function requestInit(init: RequestInit = {}): RequestInit {
  return { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) };
}

function append(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

/** baseUrl 自带 /v1 或 /v1beta 时不要再拼一层 */
function versioned(base: string, version: string, path: string): string {
  const root = base.replace(/\/+$/, '');
  return root.endsWith(`/${version}`)
    ? `${root}${path}`
    : `${root}/${version}${path}`;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  fallbackHeaders?: HeadersInit,
): Promise<unknown> {
  let response = await fetch(url, requestInit(init));
  if ((response.status === 401 || response.status === 403) && fallbackHeaders)
    response = await fetch(
      url,
      requestInit({ ...init, headers: fallbackHeaders }),
    );
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const detail = body ? `: ${body.slice(0, 300)}` : '';
    throw new Error(`HTTP ${response.status} ${response.statusText}${detail}`);
  }
  return response.json();
}

function modelId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  if ('id' in value && typeof value.id === 'string') {
    return value.id;
  }
  if ('name' in value && typeof value.name === 'string') {
    // Gemini 的 name 形如 "models/gemini-2.5-pro"
    return value.name.replace(/^models\//, '');
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function modelCatalog(value: unknown): ProviderModel[] {
  if (Array.isArray(value)) {
    const entries = new Map<string, ProviderModel>();
    for (const item of value) {
      const id = modelId(item);
      if (!id || entries.has(id)) continue;
      const model: ProviderModel = { id };
      if (isRecord(item)) {
        const raw = item;
        const context = [
          raw['context_window'],
          raw['context_length'],
          raw['max_context_length'],
          raw['inputTokenLimit'],
        ].find(
          (value): value is number =>
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value > 0,
        );
        if (context !== undefined) model.contextWindowSize = context;
        const price = raw['price_description'];
        if (typeof price === 'string')
          model.priceDescription = price.slice(0, 4000);
      }
      entries.set(id, model);
    }
    return [...entries.values()];
  }
  if (value && typeof value === 'object') {
    if ('data' in value && Array.isArray(value.data))
      return modelCatalog(value.data);
    if ('models' in value && Array.isArray(value.models))
      return modelCatalog(value.models);
  }
  return [];
}

/**
 * 用账号的 API Key 去上游拉模型列表。
 * 保留上下文窗口和上游价格说明。
 */
export async function fetchProviderModelCatalog(
  account: ProviderAccount,
  apiKey: string,
): Promise<ProviderModel[]> {
  switch (account.protocol) {
    case 'openai': {
      const value = await fetchJson(
        append(account.baseUrl.replace(/\/responses\/?$/, ''), '/models'),
        {
          headers: { Authorization: `Bearer ${apiKey}` },
        },
      );
      return modelCatalog(value);
    }
    case 'anthropic': {
      const value = await fetchJson(
        versioned(account.baseUrl, 'v1', '/models'),
        {
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
        },
        {
          Authorization: `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
        },
      );
      return modelCatalog(value);
    }
    case 'gemini': {
      const url = `${versioned(account.baseUrl, 'v1beta', '/models')}?key=${encodeURIComponent(apiKey)}`;
      const value = await fetchJson(url, {});
      return modelCatalog(value);
    }
    default:
      throw new Error(`Unsupported protocol: ${String(account.protocol)}`);
  }
}

export async function fetchProviderModels(
  account: ProviderAccount,
  apiKey: string,
): Promise<string[]> {
  return (await fetchProviderModelCatalog(account, apiKey)).map(
    (model) => model.id,
  );
}
