/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  endpoints,
  searchService,
  type SearchService,
} from './web-search-providers.js';

describe('search provider responses', () => {
  afterEach(() => vi.unstubAllGlobals());
  const hit = { title: 'GXDE', url: 'https://example.org/gxde' };
  const cases: Array<[SearchService, unknown]> = [
    [
      'deepseek',
      {
        content: [
          {
            type: 'web_search_tool_result',
            content: [{ ...hit, type: 'web_search_result' }],
          },
        ],
      },
    ],
    ['exa', { results: [{ ...hit, highlights: ['Desktop environment'] }] }],
    ['perplexity', { search_results: [hit] }],
    ['perplexity', { citations: [hit.url] }],
  ];
  it.each(cases)('extracts source links from %s', async (service, payload) => {
    const request = vi.fn().mockResolvedValue(Response.json(payload));
    vi.stubGlobal('fetch', request);
    const result = await searchService(service, 'example-key', {
      query: 'GXDE',
      signal: new AbortController().signal,
    });
    expect(request).toHaveBeenCalledWith(
      endpoints[service],
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer example-key',
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      outcome: { sources: [{ url: hit.url, opened: false }] },
    });
  });
  it('rejects DeepSeek narration without a search result block', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ content: [{ type: 'text', text: hit.url }] }),
        ),
    );
    expect(
      await searchService('deepseek', 'example-key', {
        query: 'GXDE',
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ ok: false });
  });
});
