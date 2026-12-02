/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  PROVIDER_PRESETS,
  type ProviderAccount,
} from '@google/gemini-cli-core';

export interface ProviderBillingPolicy {
  official: boolean;
  providerId?: string;
  query:
    | 'balance'
    | 'quota'
    | 'balance-or-quota'
    | 'separate-credentials'
    | 'console'
    | 'unverified'
    | 'manual';
  automatic: boolean;
}

/** Identify the endpoint owner, never the model name or a user-editable providerId. */
export function providerBillingPolicy(
  account: ProviderAccount,
): ProviderBillingPolicy {
  const url = new URL(account.baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password)
    return { official: false, query: 'manual', automatic: false };
  const preset = PROVIDER_PRESETS.find((p) => {
    const endpoints =
      typeof p.baseUrl === 'string' ? [p.baseUrl] : p.baseUrl.map((e) => e.url);
    return endpoints.some(
      (endpoint) => new URL(endpoint).origin === url.origin,
    );
  });
  const extras: Record<string, string> = {
    'https://api.mistral.ai': 'mistral',
    'https://api.minimax.cn': 'minimax',
    'https://api.anthropic.com': 'anthropic',
    'https://api.openai.com': 'openai',
    'https://generativelanguage.googleapis.com': 'gemini',
    'https://open.bigmodel.cn': 'bigmodel',
  };
  const providerId = preset?.id ?? extras[url.origin];
  if (!providerId)
    return { official: false, query: 'manual', automatic: false };
  const codingPlan = /\/(?:coding|anthropic)(?:\/|$)/.test(url.pathname);
  let query: ProviderBillingPolicy['query'];
  switch (providerId) {
    case 'deepseek':
    case 'moonshot':
      query = 'balance';
      break;
    case 'minimax':
      query = 'balance-or-quota';
      break;
    case 'zai':
    case 'bigmodel':
      query = codingPlan ? 'quota' : 'console';
      break;
    case 'alibabaStandard':
    case 'mistral':
    case 'anthropic':
    case 'openai':
    case 'gemini':
      query = 'separate-credentials';
      break;
    case 'idealab':
    case 'modelscope':
      query = 'unverified';
      break;
    default:
      query = 'console';
  }
  return {
    official: true,
    providerId,
    query,
    automatic: ['balance', 'quota', 'balance-or-quota'].includes(query),
  };
}
