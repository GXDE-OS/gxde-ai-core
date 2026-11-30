/**
 * @license
 * Copyright 2025 Qwen Team
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  searchServices,
  searchService,
  type SearchService,
} from './web-search-providers.js';
import { loadSearchKey } from '../providers/search-keys.js';
import type { Config } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { wrapUntrusted } from '../utils/textUtils.js';
import { DashScopeWebSearchBackend } from './web-search-dashscope.js';
import {
  sliceAtCharBoundary,
  type WebSearchBackendConfig,
  type WebSearchBackendRequest,
} from './web-search-backend.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ExecuteOptions,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { QWEN_WEB_SEARCH_TOOL_NAME } from './tool-names.js';
import type { WebSearchToolParams } from './web-search.js';

const defaultUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const domains = [
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  'maas.aliyuncs.com',
  'maas.qwencloudapi.com',
  'maas.qianwenaiapi.com',
];

function boundedInteger(
  raw: string | undefined,
  fallback: number,
  max: number,
) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
}

async function resolveBackend(
  config: Config,
): Promise<WebSearchBackendConfig | undefined> {
  const primary = config.getContentGeneratorConfig();
  const account = primary?.providerAccount;
  const explicitKey =
    (await loadSearchKey('dashscope')) ||
    process.env['WEB_SEARCH_API_KEY'] ||
    process.env['DASHSCOPE_API_KEY'];
  const explicitUrl = process.env['WEB_SEARCH_BASE_URL'];
  // A separate endpoint must carry its own key. Never forward credentials
  // belonging to a different model account or region.
  const baseUrl = explicitUrl || (explicitKey ? defaultUrl : account?.baseUrl);
  const apiKey =
    explicitKey ||
    (!explicitUrl && account?.protocol === 'openai'
      ? primary?.apiKey
      : undefined);
  if (!baseUrl || !apiKey || !URL.canParse(baseUrl)) return undefined;
  const url = new URL(baseUrl);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !domains.some(
      (domain) =>
        url.hostname === domain || url.hostname.endsWith('.' + domain),
    ) ||
    (!explicitUrl && /^coding(?:-intl)?\./.test(url.hostname))
  )
    return undefined;
  return {
    baseUrl,
    apiKey,
    modelId: process.env['WEB_SEARCH_MODEL'] || 'qwen3.8-flash',
    webExtractor: process.env['WEB_SEARCH_EXTRACTOR'] !== 'false',
    timeoutMs: boundedInteger(
      process.env['WEB_SEARCH_TIMEOUT_MS'],
      120000,
      600000,
    ),
  };
}

type SearchParams = WebSearchToolParams & {
  provider?: SearchService | 'dashscope';
};

async function selectBackend(
  config: Config,
  provider?: SearchParams['provider'],
) {
  if (!provider || provider === 'dashscope') {
    const options = await resolveBackend(config);
    if (options)
      return {
        name: 'DashScope',
        backend: new DashScopeWebSearchBackend(options),
      };
  }
  const primary = config.getContentGeneratorConfig();
  const baseUrl = primary?.providerAccount?.baseUrl;
  for (const service of searchServices) {
    if (provider && provider !== service) continue;
    const accountKey =
      service === 'deepseek' &&
      baseUrl &&
      URL.canParse(baseUrl) &&
      new URL(baseUrl).origin === 'https://api.deepseek.com'
        ? primary?.apiKey
        : undefined;
    const key =
      (await loadSearchKey(service)) ||
      process.env[service.toUpperCase() + '_API_KEY'] ||
      accountKey;
    if (key)
      return {
        name: service,
        backend: {
          search: (request: WebSearchBackendRequest) =>
            searchService(service, key, request),
        },
      };
  }
  return undefined;
}

class QwenSearchInvocation extends BaseToolInvocation<
  SearchParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SearchParams,
    bus: MessageBus,
    private readonly budget: { calls: number; session: string },
    name: string,
    displayName: string,
  ) {
    super(params, bus, name, displayName);
  }

  getDescription() {
    return `Searching the web for: ${this.params.query}`;
  }

  async execute({
    abortSignal,
    updateOutput,
  }: ExecuteOptions): Promise<ToolResult> {
    const backend = await selectBackend(this.config, this.params.provider);
    if (!backend) {
      const message =
        'Configure a supported search key in AI See settings or select a supported search account.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { type: ToolErrorType.WEB_SEARCH_FAILED, message },
      };
    }
    const session = this.config.getSessionId();
    if (session !== this.budget.session)
      Object.assign(this.budget, { session, calls: 0 });
    if (
      this.budget.calls >=
      boundedInteger(process.env['WEB_SEARCH_MAX_PER_SESSION'], 200, 10000)
    ) {
      return {
        llmContent:
          'Session web search budget reached. Continue with the evidence already gathered.',
        returnDisplay: 'Search budget reached.',
      };
    }
    this.budget.calls++;
    const result = await backend.backend.search({
      query: this.params.query,
      signal: abortSignal,
      onProgress: updateOutput,
    });
    if (!result.ok)
      return {
        llmContent: result.message,
        returnDisplay: result.message,
        error: { type: result.errorType, message: result.message },
      };
    const { answerText, sources, partialNote, searchCount } = result.outcome;
    const evidence = [
      partialNote,
      sliceAtCharBoundary(answerText, 80000),
      ...sources
        .filter((s) => /^https?:\/\//i.test(s.url))
        .slice(0, 50)
        .map(
          (s) => `${s.opened ? 'Opened page' : 'Search candidate'}: ${s.url}`,
        ),
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      llmContent: wrapUntrusted(sliceAtCharBoundary(evidence, 100000)),
      returnDisplay: `${backend.name} completed ${searchCount} search(es).`,
    };
  }
}

export class QwenWebSearchTool extends BaseDeclarativeTool<
  SearchParams,
  ToolResult
> {
  static readonly Name = QWEN_WEB_SEARCH_TOOL_NAME;
  private readonly budget = { calls: 0, session: '' };
  constructor(
    private readonly config: Config,
    bus: MessageBus,
  ) {
    super(
      QwenWebSearchTool.Name,
      'Web Search',
      'Search the web using a configured search provider and return findings with source URLs. Use when Google Search is unavailable. Cite relevant sources, preferring opened pages.',
      Kind.Search,
      {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            enum: ['dashscope', ...searchServices],
            description:
              'Optional search provider. Omit to use a configured provider.',
          },
          query: { type: 'string', description: 'The search query.' },
        },
        required: ['query'],
      },
      bus,
      true,
      true,
    );
  }
  protected override validateToolParamValues(params: SearchParams) {
    return params.query.trim() ? null : 'The search query cannot be empty.';
  }
  protected createInvocation(params: SearchParams, bus: MessageBus) {
    return new QwenSearchInvocation(
      this.config,
      params,
      bus,
      this.budget,
      this.name,
      this.displayName,
    );
  }
}
