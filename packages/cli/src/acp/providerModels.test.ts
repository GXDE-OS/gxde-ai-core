/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 *
 * @license Copyright 2026 CharOfString <root@charofstring.cc>
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderAccount } from '@google/gemini-cli-core';
import {
  fetchProviderModelCatalog,
  fetchProviderModels,
} from './providerModels.js';
const account: ProviderAccount = {
  id: 'model-test',
  name: 'Test',
  providerId: 'custom',
  protocol: 'openai',
  baseUrl: 'https://example.test/v1/responses',
  model: 'one',
  models: [{ id: 'one' }],
};
afterEach(() => vi.unstubAllGlobals());
it('preserves upstream price descriptions and context metadata while retaining the ID-only API', async () => {
  const mock = vi.fn().mockImplementation(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'one',
              context_window: 96000,
              price_description: '0.1 credits / call',
            },
          ],
        }),
      ),
    ),
  );
  vi.stubGlobal('fetch', mock);
  expect(await fetchProviderModelCatalog(account, 'fake-key')).toEqual([
    {
      id: 'one',
      contextWindowSize: 96000,
      priceDescription: '0.1 credits / call',
    },
  ]);
  expect(mock.mock.calls[0][0]).toBe('https://example.test/v1/models');
  expect(await fetchProviderModels(account, 'fake-key')).toEqual(['one']);
});
it('supports bearer-only model listing on an Anthropic-compatible relay', async () => {
  const mock = vi
    .fn()
    .mockResolvedValueOnce(new Response('{}', { status: 401 }))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'one' }] })),
    );
  vi.stubGlobal('fetch', mock);
  expect(
    await fetchProviderModels(
      { ...account, protocol: 'anthropic', baseUrl: 'https://example.test' },
      'fake-key',
    ),
  ).toEqual(['one']);
  expect(mock.mock.calls[1][1].headers.Authorization).toBe('Bearer fake-key');
});

it.each([
  'context_window',
  'context_length',
  'max_context_length',
  'inputTokenLimit',
])('reads the upstream context size from %s', async (field) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [{ id: 'one', [field]: 1048576 }],
        }),
      ),
    ),
  );
  expect(await fetchProviderModelCatalog(account, 'fake-key')).toEqual([
    { id: 'one', contextWindowSize: 1048576 },
  ]);
});
it('ignores invalid context fields while preserving a valid alternate field', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'one', context_window: -1, max_context_length: 1048576 },
          ],
        }),
      ),
    ),
  );
  expect(await fetchProviderModelCatalog(account, 'fake-key')).toEqual([
    { id: 'one', contextWindowSize: 1048576 },
  ]);
});
