/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import {
  PROVIDER_PRESETS,
  type ProviderAccount,
} from '@google/gemini-cli-core';
import { providerBillingPolicy } from './providerBillingPolicy.js';
const account: ProviderAccount = {
  id: 'test',
  name: 'Official-looking name',
  providerId: 'deepseek',
  protocol: 'openai',
  baseUrl: 'https://example.test/v1',
  model: 'deepseek-flash',
  models: [{ id: 'deepseek-flash' }],
};
it.each(
  PROVIDER_PRESETS.flatMap((preset) =>
    (typeof preset.baseUrl === 'string'
      ? [preset.baseUrl]
      : preset.baseUrl.map((e) => e.url)
    ).map((baseUrl) => [preset.id, baseUrl]),
  ),
)(
  'recognizes the registered endpoint owner %s at %s',
  (providerId, baseUrl) => {
    const policy = providerBillingPolicy({
      ...account,
      providerId: 'custom',
      baseUrl,
    });
    expect(policy).toMatchObject({ official: true, providerId });
    expect(policy.automatic).toBe(
      ['balance', 'quota', 'balance-or-quota'].includes(policy.query),
    );
  },
);
it.each([
  'https://example.test',
  'https://api.deepseek.com.example.test',
  'https://example.test/api.deepseek.com',
  'http://api.deepseek.com',
  'https://user:password@api.deepseek.com',
])('never trusts names or URL substrings for %s', (baseUrl) => {
  expect(providerBillingPolicy({ ...account, baseUrl })).toEqual({
    official: false,
    query: 'manual',
    automatic: false,
  });
});
it('recognizes a manually configured official provider without implying its model key can query billing', () => {
  expect(
    providerBillingPolicy({ ...account, baseUrl: 'https://api.mistral.ai/v1' }),
  ).toEqual({
    official: true,
    providerId: 'mistral',
    query: 'separate-credentials',
    automatic: false,
  });
});

it('distinguishes GLM Coding Plan from the standard pay-as-you-go endpoint', () => {
  expect(
    providerBillingPolicy({
      ...account,
      baseUrl: 'https://api.z.ai/api/paas/v4',
    }),
  ).toMatchObject({ official: true, query: 'console', automatic: false });
  expect(
    providerBillingPolicy({
      ...account,
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    }),
  ).toMatchObject({ official: true, query: 'quota', automatic: true });
});
