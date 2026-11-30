/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QwenWebSearchTool } from './qwen-web-search.js';
import type { Config } from '../config/config.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';

function stream(events: unknown[]) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  );
}

vi.mock('../providers/search-keys.js', () => ({
  loadSearchKey: vi.fn().mockResolvedValue(undefined),
}));

describe('DashScope web_search', () => {
  const request = vi.fn<typeof fetch>();
  const query = 'GXDE 桌面环境';
  function invocation(
    baseUrl = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  ) {
    const config = {
      getContentGeneratorConfig: () => ({
        providerAccount: { protocol: 'openai', baseUrl },
        apiKey: 'test-only',
      }),
      getSessionId: () => 'session',
    } as unknown as Config;
    return new QwenWebSearchTool(config, createMockMessageBus()).build({
      query,
    });
  }
  beforeEach(() => {
    request.mockReset();
    vi.stubGlobal('fetch', request);
    for (const name of [
      'WEB_SEARCH_API_KEY',
      'DASHSCOPE_API_KEY',
      'WEB_SEARCH_BASE_URL',
      'WEB_SEARCH_MODEL',
      'WEB_SEARCH_EXTRACTOR',
    ])
      vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('searches with the selected regional account and separates opened sources from candidates', async () => {
    request.mockResolvedValue(
      stream([
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [
              {
                type: 'web_search_call',
                action: {
                  sources: [
                    { url: 'https://example.org' },
                    { url: 'https://example.org/also' },
                  ],
                },
              },
              { type: 'web_extractor_call', urls: ['https://example.org'] },
              { type: 'message', content: [{ text: 'GXDE result' }] },
            ],
          },
        },
      ]),
    );
    const result = await invocation().execute({
      abortSignal: new AbortController().signal,
    });
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/responses',
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      store: false,
      tools: [{ type: 'web_search' }, { type: 'web_extractor' }],
    });
    expect(result.llmContent).toContain('<untrusted_context>');
    expect(result.llmContent).toContain('GXDE result');
    expect(result.llmContent).toContain('Opened page: https://example.org');
    expect(result.llmContent).toContain(
      'Search candidate: https://example.org/also',
    );
  });
  it('rejects narration when no search ran, including the retry', async () => {
    request.mockImplementation(async () =>
      stream([
        {
          type: 'response.completed',
          response: {
            output: [{ type: 'message', content: [{ text: 'ungrounded' }] }],
          },
        },
      ]),
    );
    const result = await invocation().execute({
      abortSignal: new AbortController().signal,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(result.error).toBeDefined();
    expect(result.llmContent).not.toContain('ungrounded');
  });
  it('does not send another provider’s key to DashScope', async () => {
    vi.stubEnv(
      'WEB_SEARCH_BASE_URL',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    const result = await invocation('https://example.org').execute({
      abortSignal: new AbortController().signal,
    });
    expect(result.error).toBeDefined();
    expect(request).not.toHaveBeenCalled();
  });
  it('uses a separate search key with a non-DashScope chat account', async () => {
    vi.stubEnv('WEB_SEARCH_API_KEY', 'dedicated-key');
    request.mockResolvedValue(new Response(null, { status: 429 }));
    const result = await invocation('https://example.org').execute({
      abortSignal: new AbortController().signal,
    });
    expect(request.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: 'Bearer dedicated-key',
    });
    expect(result.error?.message).toContain('429');
  });
});
