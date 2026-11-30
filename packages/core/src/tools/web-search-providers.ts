/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import { ToolErrorType } from './tool-error.js';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from './web-search-backend.js';

export const searchServices = ['deepseek', 'exa', 'perplexity'] as const;
export type SearchService = (typeof searchServices)[number];
export const endpoints: Record<SearchService, string> = {
  deepseek: 'https://api.deepseek.com/anthropic/v1/messages',
  exa: 'https://api.exa.ai/search',
  perplexity: 'https://api.perplexity.ai/chat/completions',
};

const row = z.object({
  url: z.string(),
  title: z.string().nullish(),
  snippet: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  type: z.string().optional(),
});
const rows = z
  .array(z.unknown())
  .catch([])
  .transform((items) =>
    items.flatMap((item) => {
      const parsed = row.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  );
const deepseekBlock = z.object({
  type: z.literal('web_search_tool_result'),
  content: rows,
});

function resultRows(service: SearchService, data: unknown) {
  switch (service) {
    case 'exa':
      return z.object({ results: rows }).parse(data).results;
    case 'perplexity': {
      const { search_results, citations } = z
        .object({
          search_results: rows,
          citations: z.array(z.string()).catch([]),
        })
        .parse(data);
      return search_results.length
        ? search_results
        : citations.map((url) => row.parse({ url }));
    }
    case 'deepseek':
      return z
        .object({ content: z.array(z.unknown()) })
        .parse(data)
        .content.flatMap((item) => {
          const block = deepseekBlock.safeParse(item);
          return block.success
            ? block.data.content.filter(
                (hit) => hit.type === 'web_search_result',
              )
            : [];
        });
    default:
      throw new Error('Unsupported search service');
  }
}

export async function searchService(
  service: SearchService,
  key: string,
  { query, signal }: WebSearchBackendRequest,
): Promise<WebSearchBackendResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + key,
  };
  const messages = [{ role: 'user', content: query }];
  let body;
  switch (service) {
    case 'deepseek':
      headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
      body = {
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Perform a web search for the query: ' + query,
              },
            ],
          },
        ],
        tools: [
          { name: 'web_search', type: 'web_search_20250305', max_uses: 5 },
        ],
      };
      break;
    case 'exa':
      body = {
        query,
        numResults: 10,
        contents: { highlights: { highlightsPerUrl: 2 } },
      };
      break;
    case 'perplexity':
      body = { model: 'sonar', messages };
      break;
    default:
      throw new Error('Unsupported search service');
  }
  const failure = (message: string): WebSearchBackendResult => ({
    ok: false,
    message,
    errorType: ToolErrorType.WEB_SEARCH_FAILED,
  });
  try {
    const response = await fetch(endpoints[service], {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    });
    if (!response.ok)
      return failure(service + ' search returned HTTP ' + response.status);
    const hits = resultRows(service, await response.json())
      .filter((hit) => URL.canParse(hit.url) && /^https?:\/\//i.test(hit.url))
      .slice(0, 50);
    if (!hits.length)
      return failure(service + ' returned no usable search results.');
    return {
      ok: true,
      outcome: {
        answerText: hits
          .map((hit) =>
            [hit.title, hit.url, hit.snippet, ...(hit.highlights || [])]
              .filter(Boolean)
              .join('\n'),
          )
          .join('\n\n'),
        sources: hits.map(({ url }) => ({ url, opened: false })),
        executedQueries: [query],
        searchCount: 1,
      },
    };
  } catch {
    signal.throwIfAborted();
    return failure(service + ' search failed to return a valid response.');
  }
}
