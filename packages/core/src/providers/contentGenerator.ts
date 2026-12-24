/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  inlineMediaBlock,
  anthropicMediaBlock,
  type InlineMediaBlock,
} from './documentContent.js';
import { pdfToText } from './pdfText.js';
import {
  GenerateContentResponse,
  FinishReason,
  type Blob,
  type Content,
  type Part,
  type GenerateContentParameters,
  type CountTokensParameters,
  type CountTokensResponse,
  type EmbedContentResponse,
} from '@google/genai';
import { z } from 'zod';
import type { ContentGenerator } from '../core/contentGenerator.js';
import { PROVIDER_REASONING_PREFIX, type ProviderAccount } from './types.js';
import {
  getProviderReasoningEffort,
  effortInstruction,
  type ReasoningEffort,
} from '../core/reasoningEffort.js';
import { isContextWindowExceededError } from '../utils/errors.js';
import { estimateTokenCountSync } from '../utils/tokenCalculation.js';

type Json = Record<string, unknown>;

interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

const openAIContentSchema = z.union([
  z.string(),
  z
    .array(
      z.union([
        z.string(),
        z.object({ type: z.string(), text: z.string().optional() }),
      ]),
    )
    .transform((parts) =>
      parts
        .map((part) => {
          if (typeof part === 'string') {
            return part;
          }

          return part.type === 'text' || part.type === 'output_text'
            ? part.text
            : '';
        })
        .join(''),
    ),
]);

const openAIChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: openAIContentSchema.nullish(),
            reasoning_content: z.string().nullish(),
            reasoning: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number(),
                  // Some OpenAI-compatible providers send null instead of
                  // omitting these fields on continuation deltas.
                  id: z.string().nullish(),
                  function: z
                    .object({
                      name: z.string().nullish(),
                      arguments: z.string().nullish(),
                    })
                    .nullish(),
                }),
              )
              .optional(),
          })
          .optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: z
    .object({
      cost: z.unknown().optional(),
      currency: z.unknown().optional(),
      prompt_tokens: z.number().optional(),
      prompt_cache_hit_tokens: z.number().optional(),
      prompt_tokens_details: z
        .object({ cached_tokens: z.number().optional() })
        .optional(),
      completion_tokens: z.number().optional(),
    })
    .nullish(),
  error: z.unknown().optional(),
});

const anthropicEventSchema = z.object({
  type: z.string(),
  index: z.number().optional(),
  content_block: z
    .object({
      type: z.string(),
      id: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  delta: z
    .object({
      text: z.string().optional(),
      thinking: z.string().optional(),
      partial_json: z.string().optional(),
      stop_reason: z.string().nullish(),
    })
    .optional(),
  message: z
    .object({
      usage: z
        .object({
          input_tokens: z.number().optional(),
          cache_read_input_tokens: z.number().optional(),
          cache_creation_input_tokens: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .optional(),
  error: z.unknown().optional(),
});

const CONTEXT_WINDOW_EXCEEDED =
  'Provider request exceeds the model context window.';

// Every Claude model since Claude 4 accepts this. Older models and relays with
// a lower cap reject it, and the request falls back to the limit they name.
const DEFAULT_ANTHROPIC_MAX_TOKENS = 32_000;
const FALLBACK_ANTHROPIC_MAX_TOKENS = 8192;

const errorBodySchema = z.object({
  type: z.string().nullish(),
  code: z.union([z.string(), z.number()]).nullish(),
  status: z.union([z.string(), z.number()]).nullish(),
  message: z.string().nullish(),
});

/** The provider's own explanation on one line, without credentials. */
function errorDetail(message: string | null | undefined, apiKey: string) {
  let text = message ?? '';
  if (apiKey) {
    text = text.split(apiKey).join('***');
  }

  text = text
    .replace(/\b(sk|key|Bearer)[-_ ][\w.*-]{6,}/gi, '***')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function httpErrorDetail(body: string, apiKey: string): string {
  try {
    const json: unknown = JSON.parse(body);
    const parsed = z
      .union([z.object({ error: errorBodySchema }), errorBodySchema])
      .parse(json);
    return errorDetail(
      'error' in parsed ? parsed.error.message : parsed.message,
      apiKey,
    );
  } catch {
    return '';
  }
}

/**
 * An error event inside a stream that started with HTTP 200. Such failures are
 * mostly transient, so they get a retryable status unless the provider names a
 * permanent cause.
 */
function streamError(error: unknown, apiKey: string): Error {
  if (isContextWindowExceededError(JSON.stringify(error) ?? '')) {
    return new Error(CONTEXT_WINDOW_EXCEEDED);
  }

  const parsed = errorBodySchema.safeParse(
    typeof error === 'string' ? { message: error } : error,
  );
  const body = parsed.success ? parsed.data : {};
  const kind = [body.type, body.code, body.status].filter(Boolean).join(' ');
  const named = [body.status, body.code]
    .map(Number)
    .find((value) => value >= 400 && value < 600);
  const permanent =
    /invalid|authentication|permission|not_found|billing|insufficient|quota|arrear|content_filter|data_inspection|too_large|unsupported/i;
  const status =
    named ??
    (permanent.test(kind)
      ? 400
      : /overloaded/i.test(kind)
        ? 529
        : /rate_?limit|throttl/i.test(kind)
          ? 429
          : 500);
  const detail = errorDetail(body.message, apiKey);
  return Object.assign(
    new Error(
      `Provider reported a streaming error${kind ? ` (${errorDetail(kind, apiKey)})` : ''}${detail ? `: ${detail}` : '.'}`,
    ),
    { status },
  );
}

function isPdf(media: Blob | undefined): media is Blob & { data: string } {
  return (
    !!media?.data &&
    media.mimeType?.split(';', 1)[0].trim().toLowerCase() === 'application/pdf'
  );
}

function pdfsIn(request: GenerateContentParameters) {
  return contents(request.contents)
    .flatMap((content) => content.parts ?? [])
    .flatMap((part) => [
      part.inlineData,
      ...(part.functionResponse?.parts ?? []).map((p) => p.inlineData),
    ])
    .filter(isPdf);
}

function isCompleteCall(call: { arguments: string }): boolean {
  try {
    return !!call.arguments.trim() && !!JSON.parse(call.arguments);
  } catch {
    return false;
  }
}

type MessageBlock = { type: 'text'; text: string } | InlineMediaBlock;

interface OpenAIMessage {
  role: string;
  content: string | MessageBlock[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

function contents(value: GenerateContentParameters['contents']): Content[] {
  return (Array.isArray(value) ? value : [value]).map((item) => {
    if (typeof item === 'string') {
      return { role: 'user', parts: [{ text: item }] };
    }

    if (Array.isArray(item)) {
      return {
        role: 'user',
        parts: item.map((part: Part | string) =>
          typeof part === 'string' ? { text: part } : part,
        ),
      };
    }

    if ('parts' in item) {
      return item;
    }

    if (
      'text' in item ||
      'inlineData' in item ||
      'fileData' in item ||
      'functionCall' in item ||
      'functionResponse' in item
    ) {
      return { role: 'user', parts: [item] };
    }

    return { role: 'user', parts: [] };
  });
}

function systemText(request: GenerateContentParameters): string {
  const value = request.config?.systemInstruction;
  if (!value) {
    return '';
  }

  return contents(value)
    .flatMap((c) => c.parts ?? [])
    .map((p) => p.text ?? '')
    .join('\n');
}

function toolSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(toolSchema);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== 'propertyOrdering')
      .map(([k, v]) => [
        k,
        k === 'type' && typeof v === 'string' ? v.toLowerCase() : toolSchema(v),
      ]),
  );
}

export function openAIMessages(
  request: GenerateContentParameters,
  documentFormat: 'file' | 'document_url' = 'file',
  pdfTexts?: ReadonlyMap<string, string>,
): OpenAIMessage[] {
  const mediaBlock = (media: Blob): MessageBlock => {
    const text = isPdf(media) ? pdfTexts?.get(media.data) : undefined;
    return text === undefined
      ? inlineMediaBlock(media, documentFormat)
      : { type: 'text', text };
  };

  const result: OpenAIMessage[] = [];
  const system = systemText(request);
  if (system) {
    result.push({ role: 'system', content: system });
  }

  const pending: Array<{ id: string; name: string }> = [];
  for (const content of contents(request.contents)) {
    const parts = content.parts ?? [];
    const calls: NonNullable<OpenAIMessage['tool_calls']> = [];
    const blocks: MessageBlock[] = [];
    let reasoning = '';
    for (const part of parts) {
      if (part.text !== undefined) {
        if (part.thought) {
          reasoning += part.text;
        } else {
          blocks.push({ type: 'text', text: part.text });
        }
      } else if (part.inlineData) {
        blocks.push(mediaBlock(part.inlineData));
      } else if (part.functionCall) {
        if (
          !reasoning &&
          part.thoughtSignature?.startsWith(PROVIDER_REASONING_PREFIX)
        ) {
          reasoning = Buffer.from(
            part.thoughtSignature.slice(PROVIDER_REASONING_PREFIX.length),
            'base64',
          ).toString('utf8');
        }

        const call = part.functionCall;
        const id =
          call.id || `call_${pending.length}_${result.length}_${calls.length}`;
        pending.push({ id, name: call.name ?? '' });
        calls.push({
          id,
          type: 'function',
          function: {
            name: call.name ?? '',
            arguments: JSON.stringify(call.args ?? {}),
          },
        });
      } else if (part.functionResponse) {
        const response = part.functionResponse;
        const index = pending.findIndex((c) =>
          response.id ? c.id === response.id : c.name === response.name,
        );
        const id = response.id ?? pending[index]?.id;
        if (!id) {
          throw new Error('Tool response has no matching tool call.');
        }

        if (index >= 0) {
          pending.splice(index, 1);
        }

        result.push({
          role: 'tool',
          tool_call_id: id,
          content: JSON.stringify(response.response ?? {}),
        });
        // OpenCode keeps tool media outside JSON tool output, in the next user content.
        for (const media of response.parts ?? []) {
          if (media.inlineData) {
            blocks.push(mediaBlock(media.inlineData));
          }
        }
      } else if (part.fileData) {
        throw new Error(
          'File URIs are not supported by this provider route; use inline content.',
        );
      }
    }

    if (blocks.length || calls.length || reasoning) {
      const textOnly = blocks.every((b) => b['type'] === 'text');
      result.push({
        role: content.role === 'model' ? 'assistant' : 'user',
        content: textOnly
          ? blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
          : blocks,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    }
  }

  return result;
}

function anthropicMessages(
  request: GenerateContentParameters,
  pdfTexts?: ReadonlyMap<string, string>,
): Array<{ role: string; content: Json[] }> {
  const result: Array<{ role: string; content: Json[] }> = [];
  for (const message of openAIMessages(request, 'file', pdfTexts)) {
    if (message['role'] === 'system') {
      continue;
    }

    const role = message['role'] === 'assistant' ? 'assistant' : 'user';
    const blocks: Json[] = [];
    if (message['role'] === 'tool') {
      blocks.push({
        type: 'tool_result',
        tool_use_id: message['tool_call_id'],
        content: message['content'],
      });
    } else {
      const content = message['content'];
      if (typeof content === 'string' && content) {
        blocks.push({ type: 'text', text: content });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block['type'] === 'text') {
            blocks.push(block);
          } else {
            blocks.push(anthropicMediaBlock(block));
          }
        }
      }

      for (const call of message.tool_calls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: JSON.parse(call.function.arguments),
        });
      }
    }

    if (!blocks.length) {
      continue;
    }

    const previous = result[result.length - 1];
    if (previous?.['role'] === role) {
      previous.content.push(...blocks);
    } else {
      result.push({ role, content: blocks });
    }
  }

  return result;
}

export async function* readSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line && data.length) {
          yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).trimStart());
        }
      }

      if (done) {
        break;
      }
    }

    if (buffer.startsWith('data:')) {
      data.push(buffer.slice(5).trimStart());
    }

    if (data.length) {
      yield data.join('\n');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function response(
  parts: Part[],
  finishReason?: FinishReason,
): GenerateContentResponse {
  const result = new GenerateContentResponse();
  result.candidates = [
    {
      index: 0,
      content: { role: 'model', parts },
      ...(finishReason ? { finishReason } : {}),
    },
  ];
  return result;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Length of the longest suffix of `text` that is a prefix of `tag`. */
function partialTagLength(text: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
    if (text.endsWith(tag.slice(0, n))) {
      return n;
    }
  }

  return 0;
}

/**
 * Splits streamed content from servers that inline reasoning as a leading
 * `<think>…</think>` block into thought and answer parts. Only a block at the
 * very start of the content counts, so answers that mention the tag are kept.
 */
export class ThinkTagSplitter {
  private state: 'start' | 'thinking' | 'answer' = 'start';

  private buffer = '';

  private trimAnswerStart = false;

  push(text: string): Part[] {
    this.buffer += text;
    const parts: Part[] = [];
    if (this.state === 'start') {
      const trimmed = this.buffer.trimStart();
      if (
        !trimmed ||
        (trimmed.length < THINK_OPEN.length && THINK_OPEN.startsWith(trimmed))
      ) {
        return parts;
      }

      if (trimmed.startsWith(THINK_OPEN)) {
        this.state = 'thinking';
        this.buffer = trimmed.slice(THINK_OPEN.length).replace(/^\s+/, '');
      } else {
        this.state = 'answer';
      }
    }

    if (this.state === 'thinking') {
      const end = this.buffer.indexOf(THINK_CLOSE);
      if (end === -1) {
        const keep = partialTagLength(this.buffer, THINK_CLOSE);
        this.emit(parts, this.buffer.slice(0, this.buffer.length - keep), true);
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        return parts;
      }

      this.emit(parts, this.buffer.slice(0, end), true);
      this.buffer = this.buffer.slice(end + THINK_CLOSE.length);
      this.state = 'answer';
      this.trimAnswerStart = true;
    }

    if (this.trimAnswerStart) {
      this.buffer = this.buffer.replace(/^\s+/, '');
      this.trimAnswerStart = !this.buffer;
    }

    this.emit(parts, this.buffer, false);
    this.buffer = '';
    return parts;
  }

  /** Releases text held back while waiting for a possible tag. */
  flush(): Part[] {
    const parts: Part[] = [];
    this.emit(parts, this.buffer, this.state === 'thinking');
    this.buffer = '';
    return parts;
  }

  private emit(parts: Part[], text: string, thought: boolean): void {
    if (text) {
      parts.push(thought ? { text, thought: true } : { text });
    }
  }
}

export class ProviderContentGenerator implements ContentGenerator {
  // Learned from rejections, so later requests are right the first time.
  private readonly outputLimits = new Map<string, number>();

  private readonly withoutPdfInput = new Set<string>();

  private readonly pdfTexts = new Map<string, string>();

  constructor(
    private readonly account: ProviderAccount,
    private readonly apiKey: string,
    private readonly currentModel: () => string,
    private readonly currentEffort: () => ReasoningEffort | undefined = () =>
      undefined,
  ) {}

  async countTokens(
    request: CountTokensParameters,
  ): Promise<CountTokensResponse> {
    // 图片的 base64 不能按字节数算 token：一张 100KB 的图会被估成几万 token，
    // 从而误触发上下文压缩/超限。按 tokenCalculation 的媒体启发式估算。
    const parts = contents(request.contents).flatMap(
      (item) => item.parts ?? [],
    );
    return { totalTokens: estimateTokenCountSync(parts) };
  }

  async embedContent(): Promise<EmbedContentResponse> {
    throw new Error('Embeddings are not supported by this provider route.');
  }

  async generateContent(
    request: GenerateContentParameters,
  ): Promise<GenerateContentResponse> {
    const parts: Part[] = [];
    let last = response([]);
    for await (const chunk of await this.generateContentStream(request)) {
      parts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
      last = chunk;
    }

    const result = response(parts, last.candidates?.[0]?.finishReason);
    result.usageMetadata = last.usageMetadata;
    return result;
  }

  async generateContentStream(
    request: GenerateContentParameters,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const anthropic = this.account.protocol === 'anthropic';
    const current = this.currentModel();
    const model =
      this.account.models.find((m) => m.id === request.model) ??
      this.account.models.find((m) => m.id === current) ??
      this.account.models.find((m) => m.id === this.account.model)!;
    if (
      request.config?.tools?.some((tool) => !('functionDeclarations' in tool))
    ) {
      throw new Error(
        'This provider route does not support Gemini built-in tools. Use function tools or an MCP server instead.',
      );
    }

    const requested = this.currentEffort();
    const effort = getProviderReasoningEffort(
      model,
      requested,
      this.account.protocol,
    );
    if (requested && !effort) {
      request = {
        ...request,
        config: {
          ...request.config,
          systemInstruction: [systemText(request), effortInstruction(requested)]
            .filter(Boolean)
            .join('\n\n'),
        },
      };
    }

    const declarations =
      request.config?.tools?.flatMap((tool) =>
        'functionDeclarations' in tool ? (tool.functionDeclarations ?? []) : [],
      ) ?? [];
    const tools = declarations.map((tool) =>
      anthropic
        ? {
            name: tool.name,
            description: tool.description,
            input_schema: toolSchema(
              tool.parametersJsonSchema ??
                tool.parameters ?? { type: 'object', properties: {} },
            ),
          }
        : {
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: toolSchema(
                tool.parametersJsonSchema ??
                  tool.parameters ?? { type: 'object', properties: {} },
              ),
            },
          },
    );
    const pdfs = pdfsIn(request);
    const messages = (pdfTexts?: ReadonlyMap<string, string>) =>
      anthropic
        ? anthropicMessages(request, pdfTexts)
        : openAIMessages(
            request,
            this.account.providerId === 'mistral' ? 'document_url' : 'file',
            pdfTexts,
          );
    let pdfAsText = pdfs.length > 0 && this.withoutPdfInput.has(model.id);
    const body: Json = {
      model: model.id,
      stream: true,
      messages: messages(
        pdfAsText
          ? await this.extractPdfs(pdfs, request.config?.abortSignal)
          : undefined,
      ),
      ...(tools.length ? { tools } : {}),
      ...(request.config?.temperature !== undefined
        ? { temperature: request.config.temperature }
        : {}),
      ...(request.config?.topP !== undefined
        ? { top_p: request.config.topP }
        : {}),
      ...(anthropic
        ? {
            system: systemText(request),
            ...(effort ? { output_config: { effort } } : {}),
            max_tokens:
              request.config?.maxOutputTokens ??
              this.outputLimits.get(model.id) ??
              DEFAULT_ANTHROPIC_MAX_TOKENS,
          }
        : {
            stream_options: { include_usage: true },
            ...(request.config?.maxOutputTokens
              ? { max_tokens: request.config.maxOutputTokens }
              : {}),
          }),
    };

    if (!anthropic) {
      const reasoning = model.reasoning;

      if (effort) {
        body['reasoning_effort'] = effort;
      }

      if (reasoning?.disableField === 'thinking') {
        body['thinking'] = { type: 'enabled' };
      }

      if (model.enableThinking !== undefined) {
        body['enable_thinking'] = model.enableThinking;
      }

      if (request.config?.responseMimeType === 'application/json') {
        body['response_format'] = { type: 'json_object' };
      }
    }

    const openRouter =
      !anthropic &&
      new URL(this.account.baseUrl).origin === 'https://openrouter.ai';
    if (openRouter) {
      body['usage'] = { include: true };
    }

    const base = this.account.baseUrl.replace(/\/$/, '');
    const url = anthropic
      ? `${base}${base.endsWith('/v1') ? '' : '/v1'}/messages`
      : `${base}/chat/completions`;
    const send = () =>
      fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: request.config?.abortSignal,
        headers: {
          'Content-Type': 'application/json',
          ...(anthropic
            ? { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${this.apiKey}` }),
        },
        body: JSON.stringify(body),
      });

    // Custom OpenAI-compatible accounts often omit capabilities from their model list.
    // Probe only on explicit selection. Keep the effort hint for gateways that ignore it.
    const probeEffort =
      requested &&
      !effort &&
      !anthropic &&
      !model.reasoning &&
      model.enableThinking !== false;
    if (probeEffort) {
      body['reasoning_effort'] = requested;
    }

    let result = await send();
    if (probeEffort && (result.status === 400 || result.status === 422)) {
      const rejection = await result.clone().text();
      if (/reasoning[_ ]effort/i.test(rejection)) {
        delete body['reasoning_effort'];
        result = await send();
      }
    }

    if (
      anthropic &&
      result.status === 400 &&
      request.config?.maxOutputTokens === undefined &&
      Number(body['max_tokens']) > FALLBACK_ANTHROPIC_MAX_TOKENS
    ) {
      const rejection = await result.clone().text();
      if (/max_tokens|max(imum)? output tokens/i.test(rejection)) {
        // "max_tokens: 32000 > 8192, which is the maximum allowed ..."
        const cap = Number(
          /max_tokens\D{0,5}\d+\s*>\s*(\d+)/.exec(rejection)?.[1],
        );
        const limit =
          cap > 0 && cap < Number(body['max_tokens'])
            ? cap
            : FALLBACK_ANTHROPIC_MAX_TOKENS;
        body['max_tokens'] = limit;
        result = await send();
        // "input length and max_tokens exceed context limit" depends on the
        // prompt, so only a cap named for the model is remembered.
        if (result.ok && limit === cap) {
          this.outputLimits.set(model.id, limit);
        }
      }
    }

    // Capability lists rarely say whether a model reads PDFs. Try natively and
    // fall back to extracted text instead of failing the whole turn.
    if (
      pdfs.length &&
      !pdfAsText &&
      [400, 404, 415, 422].includes(result.status)
    ) {
      const rejection = await result.clone().text();
      if (
        !isContextWindowExceededError({
          status: result.status,
          message: rejection.slice(0, 4096),
        })
      ) {
        pdfAsText = true;
        body['messages'] = messages(
          await this.extractPdfs(pdfs, request.config?.abortSignal),
        );
        result = await send();
        if (result.ok) {
          this.withoutPdfInput.add(model.id);
        }
      }
    }

    if (!result.ok) {
      const text = await result.text().catch(() => '');
      // Authentication errors tend to echo parts of the key.
      const detail = [401, 403].includes(result.status)
        ? ''
        : httpErrorDetail(text, this.apiKey);

      throw Object.assign(
        new Error(
          isContextWindowExceededError({
            status: result.status,
            message: text.slice(0, 4096),
          })
            ? `${CONTEXT_WINDOW_EXCEEDED} (HTTP ${result.status})`
            : `Provider request failed (HTTP ${result.status})${detail ? `: ${detail}` : '. Check the account endpoint, key, model and quota.'}`,
        ),
        { status: result.status },
      );
    }

    if (!result.body) {
      throw new Error('Provider returned an empty response stream.');
    }

    return this.parseStream(result.body, anthropic, openRouter);
  }

  private async extractPdfs(
    pdfs: Array<Blob & { data: string }>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, string>> {
    const texts = new Map<string, string>();
    for (const pdf of pdfs) {
      const text =
        this.pdfTexts.get(pdf.data) ??
        (await pdfToText(pdf.data, pdf.displayName, signal));
      signal?.throwIfAborted();
      texts.set(pdf.data, text);
    }

    // The history repeats its documents on every request; forget older ones.
    this.pdfTexts.clear();
    for (const [data, text] of texts) {
      this.pdfTexts.set(data, text);
    }

    return texts;
  }

  private async *parseStream(
    body: ReadableStream<Uint8Array>,
    anthropic: boolean,
    openRouter: boolean,
  ): AsyncGenerator<GenerateContentResponse> {
    const calls: ToolCall[] = [];
    const open = new Map<number, ToolCall>();
    let finish: FinishReason | undefined;
    let requestCost: { amount: number; currency: string } | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let cacheWriteTokens = 0;
    let uncachedTokens = 0;
    let reasoning = '';
    const thinkTags = new ThinkTagSplitter();
    for await (const data of readSSE(body)) {
      if (data === '[DONE]') {
        break;
      }

      const parts: Part[] = [];
      if (anthropic) {
        const event = anthropicEventSchema.parse(JSON.parse(data));
        if (event.type === 'error') {
          throw streamError(event.error, this.apiKey);
        }

        const usage = event.usage ?? event.message?.usage;
        if (usage) {
          uncachedTokens = usage.input_tokens ?? uncachedTokens;
          cachedTokens = usage.cache_read_input_tokens ?? cachedTokens;
          cacheWriteTokens =
            usage.cache_creation_input_tokens ?? cacheWriteTokens;
          inputTokens = uncachedTokens + cachedTokens + cacheWriteTokens;
        }

        if (event.usage) {
          outputTokens = event.usage.output_tokens ?? outputTokens;
        }

        if (event.content_block?.type === 'tool_use') {
          const call = {
            id: event.content_block.id ?? '',
            name: event.content_block.name ?? '',
            arguments: '',
          };
          calls.push(call);
          open.set(event.index ?? 0, call);
        }

        if (event.delta?.text) {
          parts.push({ text: event.delta.text });
        }

        if (event.delta?.thinking) {
          parts.push({ text: event.delta.thinking, thought: true });
        }

        if (event.delta?.partial_json) {
          const call = open.get(event.index ?? 0);
          if (call) {
            call.arguments += event.delta.partial_json;
          }
        }

        if (event.delta?.stop_reason) {
          finish =
            event.delta.stop_reason === 'max_tokens'
              ? FinishReason.MAX_TOKENS
              : FinishReason.STOP;
        }
      } else {
        const chunk = openAIChunkSchema.parse(JSON.parse(data));
        if (chunk.error) {
          throw streamError(chunk.error, this.apiKey);
        }

        const choice = chunk.choices?.[0];
        // Only reasoning_content is replayed to the provider; the `reasoning`
        // field and <think> blocks are shown but not sent back.
        if (choice?.delta?.reasoning_content) {
          reasoning += choice.delta.reasoning_content;
          parts.push({ text: choice.delta.reasoning_content, thought: true });
        } else if (choice?.delta?.reasoning) {
          parts.push({ text: choice.delta.reasoning, thought: true });
        }

        if (choice?.delta?.content) {
          parts.push(...thinkTags.push(choice.delta.content));
        }

        for (const delta of choice?.delta?.tool_calls ?? []) {
          let call = open.get(delta.index);
          if (!call || (delta.id && call.id && delta.id !== call.id)) {
            call = { id: '', name: '', arguments: '' };
            calls.push(call);
            open.set(delta.index, call);
          }

          if (delta.id) {
            call.id = delta.id;
          }

          if (delta.function?.name) {
            call.name += delta.function.name;
          }

          if (delta.function?.arguments) {
            call.arguments += delta.function.arguments;
          }
        }

        if (choice?.finish_reason) {
          finish =
            choice.finish_reason === 'length'
              ? FinishReason.MAX_TOKENS
              : choice.finish_reason === 'content_filter'
                ? FinishReason.SAFETY
                : FinishReason.STOP;
        }

        if (chunk.usage) {
          const { cost, currency = openRouter ? 'USD' : undefined } =
            chunk.usage;
          if (
            typeof cost === 'number' &&
            Number.isFinite(cost) &&
            cost >= 0 &&
            typeof currency === 'string' &&
            /^[A-Z]{3}$/.test(currency)
          ) {
            requestCost = { amount: cost, currency };
          }

          cachedTokens =
            chunk.usage.prompt_cache_hit_tokens ??
            chunk.usage.prompt_tokens_details?.cached_tokens ??
            cachedTokens;
          inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
          outputTokens = chunk.usage.completion_tokens ?? outputTokens;
        }
      }

      if (parts.length) {
        yield response(parts);
      }
    }

    if (!finish) {
      throw Object.assign(
        new Error(
          'Provider stream ended before a completion marker. Please retry.',
        ),
        { code: 'ERR_STREAM_PREMATURE_CLOSE' },
      );
    }

    const held = thinkTags.flush();
    if (held.length) {
      yield response(held);
    }

    const parts: Part[] = [];
    // The output limit can cut the last call short. Running it with partial
    // arguments would be wrong, and failing would lose the whole turn.
    if (finish === FinishReason.MAX_TOKENS && calls.length) {
      const last = calls[calls.length - 1];
      if (!isCompleteCall(last)) {
        calls.pop();
        yield response([
          {
            text: `\n\n[Tool call "${last.name}" was cut off at the output token limit and was not run.]\n\n`,
          },
        ]);
      }
    }

    for (const call of calls) {
      if (!call.id || !call.name) {
        throw new Error('Provider returned an incomplete tool call.');
      }

      let args: unknown;
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        throw Object.assign(
          new Error('Provider returned malformed tool arguments.'),
          { code: 'ERR_STREAM_PREMATURE_CLOSE' },
        );
      }

      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Invalid tool arguments from provider.');
      }

      parts.push({
        ...(reasoning && parts.length === 0
          ? {
              thoughtSignature:
                PROVIDER_REASONING_PREFIX +
                Buffer.from(reasoning).toString('base64'),
            }
          : {}),
        functionCall: {
          id: call.id,
          name: call.name,
          args: z.record(z.unknown()).parse(args),
        },
      });
    }

    const final = response(parts, finish);
    final.usageMetadata = {
      ...(requestCost ? { requestCost } : {}),
      cachedContentTokenCount: cachedTokens,
      ...(cacheWriteTokens ? { cacheWriteTokenCount: cacheWriteTokens } : {}),
      promptTokenCount: inputTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: inputTokens + outputTokens,
    };

    yield final;
  }
}
