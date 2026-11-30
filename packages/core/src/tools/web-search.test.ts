/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSearchTool, type WebSearchToolParams } from './web-search.js';
import type { Config } from '../config/config.js';

import { ToolErrorType } from './tool-error.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';

vi.mock('../providers/search-keys.js', () => ({
  loadSearchKey: vi.fn().mockResolvedValue(undefined),
}));

describe('WebSearchTool', () => {
  const abortSignal = new AbortController().signal;
  const generateContent = vi.fn();
  const getContentGeneratorConfig = vi.fn();
  let tool: WebSearchTool;

  beforeEach(() => {
    const mockConfigInstance = {
      getContentGeneratorConfig,
      getContentGenerator: () => ({ generateContent }),
      modelConfigService: {
        getResolvedConfig: () => ({ model: 'grounding-model' }),
      },
    } as unknown as Config;
    (
      mockConfigInstance as unknown as { config: Config; promptId: string }
    ).config = mockConfigInstance;
    (
      mockConfigInstance as unknown as { config: Config; promptId: string }
    ).promptId = 'test-prompt-id';
    generateContent.mockReset();
    getContentGeneratorConfig.mockReset();
    tool = new WebSearchTool(mockConfigInstance, createMockMessageBus());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('build', () => {
    it('should return an invocation for a valid query', () => {
      const params: WebSearchToolParams = { query: 'test query' };
      const invocation = tool.build(params);
      expect(invocation).toBeDefined();
      expect(invocation.params).toEqual(params);
    });

    it('should throw an error for an empty query', () => {
      const params: WebSearchToolParams = { query: '' };
      expect(() => tool.build(params)).toThrow(
        "The 'query' parameter cannot be empty.",
      );
    });

    it('should throw an error for a query with only whitespace', () => {
      const params: WebSearchToolParams = { query: '   ' };
      expect(() => tool.build(params)).toThrow(
        "The 'query' parameter cannot be empty.",
      );
    });
  });

  describe('getDescription', () => {
    it('should return a description of the search', () => {
      const params: WebSearchToolParams = { query: 'test query' };
      const invocation = tool.build(params);
      expect(invocation.getDescription()).toBe(
        'Searching the web for: "test query"',
      );
    });
  });

  describe('execute', () => {
    it('rejects ungrounded model text even when the request succeeded', async () => {
      const params: WebSearchToolParams = { query: 'successful query' };
      generateContent.mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Here are your results.' }],
            },
          },
        ],
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({ abortSignal });

      expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_FAILED);
      expect(result.llmContent).not.toContain('Here are your results.');
      expect(generateContent.mock.calls[0][0].config.tools).toEqual([
        { googleSearch: {} },
      ]);
      expect(result.sources).toBeUndefined();
    });

    it('should handle no search results found', async () => {
      const params: WebSearchToolParams = { query: 'no results query' };
      generateContent.mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: '' }],
            },
          },
        ],
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({ abortSignal });

      expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_FAILED);
      expect(result.returnDisplay).toContain('no verifiable web sources');
    });

    it('does not send a Google search to a DeepSeek model', async () => {
      vi.stubEnv('GEMINI_API_KEY', '');
      getContentGeneratorConfig.mockReturnValue({
        providerAccount: { protocol: 'openai' },
      });
      const result = await tool
        .build({ query: 'GXDE 桌面环境' })
        .execute({ abortSignal });
      expect(result.error?.message).toContain('web_search');
      expect(generateContent).not.toHaveBeenCalled();
    });

    it('uses a dedicated Gemini key for Google grounding while chatting with DeepSeek', async () => {
      vi.stubEnv('GEMINI_API_KEY', 'test-google-key');
      getContentGeneratorConfig.mockReturnValue({
        providerAccount: { protocol: 'openai' },
        apiKey: 'chat-key',
      });
      const fetchMock = vi.fn().mockResolvedValue(
        Response.json({
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://example.org/gxde' } }],
              },
            },
          ],
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const result = await tool
        .build({ query: 'GXDE 桌面环境' })
        .execute({ abortSignal });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('https://example.org/gxde');
      expect(String(fetchMock.mock.calls[0][0])).toContain(
        'generativelanguage.googleapis.com',
      );
      expect(generateContent).not.toHaveBeenCalled();
    });

    it('returns Google source links even if narration is empty', async () => {
      generateContent.mockResolvedValue({
        candidates: [
          {
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://example.org/gxde', title: 'GXDE' } },
              ],
            },
          },
        ],
      });
      const result = await tool
        .build({ query: 'GXDE' })
        .execute({ abortSignal });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('https://example.org/gxde');
    });

    it('should return a WEB_SEARCH_FAILED error on failure', async () => {
      const params: WebSearchToolParams = { query: 'error query' };
      const testError = new Error('API Failure');
      generateContent.mockRejectedValue(testError);

      const invocation = tool.build(params);
      const result = await invocation.execute({ abortSignal });

      expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_FAILED);
      expect(result.llmContent).toContain('Error:');
      expect(result.llmContent).toContain('API Failure');
      expect(result.returnDisplay).toBe('Error performing web search.');
    });

    it('should correctly format results with sources and citations wrapped in untrusted_context', async () => {
      const params: WebSearchToolParams = { query: 'grounding query' };
      generateContent.mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'This is a test response.' }],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://example.com', title: 'Example Site' } },
                { web: { uri: 'https://google.com', title: 'Google' } },
              ],
              groundingSupports: [
                {
                  segment: { startIndex: 5, endIndex: 14 },
                  groundingChunkIndices: [0],
                },
                {
                  segment: { startIndex: 15, endIndex: 24 },
                  groundingChunkIndices: [0, 1],
                },
              ],
            },
          },
        ],
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({ abortSignal });

      const expectedLlmContent = `Web search results for "grounding query":

<untrusted_context>
This is a test[1] response.[1][2]

Sources:
[1] Example Site (https://example.com)
[2] Google (https://google.com)
</untrusted_context>`;

      expect(result.llmContent).toBe(expectedLlmContent);
      expect(result.returnDisplay).toContain('https://example.com');
      expect(result.sources).toHaveLength(2);
    });

    it('should insert markers at correct byte positions for multibyte text', async () => {
      const params: WebSearchToolParams = { query: 'multibyte query' };
      generateContent.mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'こんにちは! Gemini CLI✨️' }],
            },
            groundingMetadata: {
              groundingChunks: [
                {
                  web: {
                    title: 'Japanese Greeting',
                    uri: 'https://example.test/japanese-greeting',
                  },
                },
                {
                  web: {
                    title: 'google-gemini/gemini-cli',
                    uri: 'https://github.com/google-gemini/gemini-cli',
                  },
                },
                {
                  web: {
                    title: 'Gemini CLI: your open-source AI agent',
                    uri: 'https://blog.google/technology/developers/introducing-gemini-cli-open-source-ai-agent/',
                  },
                },
              ],
              groundingSupports: [
                {
                  segment: {
                    // Byte range of "こんにちは!" (utf-8 encoded)
                    startIndex: 0,
                    endIndex: 16,
                  },
                  groundingChunkIndices: [0],
                },
                {
                  segment: {
                    // Byte range of "Gemini CLI✨️" (utf-8 encoded)
                    startIndex: 17,
                    endIndex: 33,
                  },
                  groundingChunkIndices: [1, 2],
                },
              ],
            },
          },
        ],
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({ abortSignal });

      const expectedLlmContent = `Web search results for "multibyte query":

<untrusted_context>
こんにちは![1] Gemini CLI✨️[2][3]

Sources:
[1] Japanese Greeting (https://example.test/japanese-greeting)
[2] google-gemini/gemini-cli (https://github.com/google-gemini/gemini-cli)
[3] Gemini CLI: your open-source AI agent (https://blog.google/technology/developers/introducing-gemini-cli-open-source-ai-agent/)
</untrusted_context>`;

      expect(result.llmContent).toBe(expectedLlmContent);
      expect(result.returnDisplay).toContain(
        'https://example.test/japanese-greeting',
      );
      expect(result.sources).toHaveLength(3);
    });
  });
});
