/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
  type Mocked,
  type MockInstance,
} from 'vitest';
import { Session } from './acpSession.js';
import { skillsRevision } from './acpSkills.js';

vi.mock('./acpSkills.js', () => ({ skillsRevision: vi.fn(() => 0) }));
import type * as acp from '@agentclientprotocol/sdk';
import {
  ReadManyFilesTool,
  ApprovalMode,
  resolveAtCommandPath,
  processSingleFileContent,
  getInjectedTurnContext,
  type GeminiChat,
  type Config,
  type MessageBus,
  type GitService,
  InvalidStreamError,
  GeminiEventType,
  type ServerGeminiStreamEvent,
  PolicyDecision,
  MessageBusType,
  type ToolConfirmationRequest,
  DiscoveredMCPTool,
  AuthType,
  type ProviderAccount,
  QuestionType,
  type Question,
  ToolConfirmationOutcome,
} from '@google/gemini-cli-core';
import type { LoadedSettings } from '../config/settings.js';
import { type Part, FinishReason } from '@google/genai';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { CommandHandler } from './acpCommandHandler.js';

vi.mock('node:fs/promises');
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    ...actual,
    resolve: vi.fn(),
  };
});

vi.mock(
  '@google/gemini-cli-core',
  async (
    importOriginal: () => Promise<typeof import('@google/gemini-cli-core')>,
  ) => {
    const actual = await importOriginal();
    return {
      ...actual,
      updatePolicy: vi.fn(),
      ReadManyFilesTool: vi.fn(),
      logToolCall: vi.fn(),
      processSingleFileContent: vi.fn(),
      resolveAtCommandPath: vi.fn(actual.resolveAtCommandPath),
    };
  },
);

async function* createMockStream(
  items: readonly ServerGeminiStreamEvent[],
): AsyncGenerator<ServerGeminiStreamEvent> {
  for (const item of items) {
    yield item;
  }

  yield {
    type: GeminiEventType.Finished,
    value: {
      reason: FinishReason.STOP,
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 10,
      },
    },
  };
}

describe('Session', () => {
  let mockChat: Mocked<GeminiChat>;
  let mockConfig: Mocked<Config>;
  let mockConnection: Mocked<acp.AgentSideConnection>;
  let session: Session;
  let mockToolRegistry: { getTool: Mock };
  let mockTool: { kind: string; build: Mock };
  let mockMessageBus: Mocked<MessageBus>;
  let mockSendMessageStream: MockInstance<
    (
      request: Part[],
      signal: AbortSignal,
      promptId: string,
    ) => AsyncGenerator<ServerGeminiStreamEvent>
  >;

  beforeEach(() => {
    vi.mocked(skillsRevision).mockReturnValue(0);
    mockChat = {
      sendMessageStream: vi.fn(),
      addHistory: vi.fn(),
      recordCompletedToolCalls: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryTurns: vi.fn().mockReturnValue([]),
      setHistory: vi.fn(),
    } as unknown as Mocked<GeminiChat>;
    mockTool = {
      kind: 'read',
      build: vi.fn().mockReturnValue({
        getDescription: () => 'Test Tool',
        toolLocations: () => [],
        shouldConfirmExecute: vi.fn().mockResolvedValue(null),
        execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
      }),
    };
    mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(mockTool),
    };
    mockMessageBus = {
      publish: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
    } as unknown as Mocked<MessageBus>;
    mockSendMessageStream = vi.fn();
    mockConfig = {
      reloadSkills: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('gemini-pro'),
      getActiveModel: vi.fn().mockReturnValue('gemini-pro'),
      getModelRouterService: vi.fn().mockReturnValue({
        route: vi.fn().mockResolvedValue({ model: 'resolved-model' }),
      }),
      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      getFileService: vi.fn().mockReturnValue({
        shouldIgnoreFile: vi.fn().mockReturnValue(false),
      }),
      getFileFilteringOptions: vi.fn().mockReturnValue({}),
      getFileSystemService: vi.fn().mockReturnValue({}),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getEnableRecursiveFileSearch: vi.fn().mockReturnValue(false),
      getDebugMode: vi.fn().mockReturnValue(false),
      getMessageBus: vi.fn().mockReturnValue(mockMessageBus),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      setApprovalMode: vi.fn(),
      setModel: vi.fn(),
      refreshAuth: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      getGeminiClient: vi.fn().mockReturnValue({
        stripThoughtsFromHistory: vi.fn(),
      }),
      isPlanEnabled: vi.fn().mockReturnValue(true),
      getCheckpointingEnabled: vi.fn().mockReturnValue(false),
      getGitService: vi.fn().mockResolvedValue({} as GitService),
      getPolicyEngine: vi.fn().mockReturnValue({
        check: vi.fn(),
      }),
      validatePathAccess: vi.fn().mockReturnValue(null),
      getWorkspaceContext: vi.fn().mockReturnValue({
        addReadOnlyPath: vi.fn(),
        getDirectories: vi.fn().mockReturnValue(['/tmp']),
      }),
      waitForMcpInit: vi.fn(),
      getDisableAlwaysAllow: vi.fn().mockReturnValue(false),
      getMaxSessionTurns: vi.fn().mockReturnValue(-1),
      geminiClient: {
        sendMessageStream: mockSendMessageStream,
        getChat: vi.fn().mockReturnValue(mockChat),
      },
      get config() {
        return this;
      },
      get toolRegistry() {
        return mockToolRegistry;
      },
    } as unknown as Mocked<Config>;
    mockConnection = {
      sessionUpdate: vi.fn(),
      requestPermission: vi.fn(),
    } as unknown as Mocked<acp.AgentSideConnection>;

    session = new Session('session-1', mockChat, mockConfig, mockConnection, {
      merged: {
        security: { enablePermanentToolApproval: true },
        mcpServers: {},
      },
      errors: [],
    } as unknown as LoadedSettings);

    (ReadManyFilesTool as unknown as Mock).mockImplementation(() => ({
      name: 'read_many_files',
      kind: 'read',
      build: vi.fn().mockReturnValue({
        getDescription: () => 'Read files',
        toolLocations: () => [],
        execute: vi.fn().mockResolvedValue({
          llmContent: ['--- file.txt ---\n\nFile content\n\n'],
        }),
      }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses caller context only for the explicitly supplied ACP request', async () => {
    const contexts: Array<string | undefined> = [];
    mockSendMessageStream.mockImplementation(async function* () {
      contexts.push(getInjectedTurnContext());
      yield { type: GeminiEventType.Content, value: 'ok' };
    });
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'first' }],
      _meta: {
        'gxde-ai-core/context_injector': { text: 'caller-selected context' },
      },
    });
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'second' }],
    });
    expect(contexts).toEqual(['caller-selected context', undefined]);
    expect(getInjectedTurnContext()).toBeUndefined();
  });

  it('does not retain injected context when a failed turn is retried without it', async () => {
    const contexts: Array<string | undefined> = [];
    mockSendMessageStream
      .mockImplementationOnce(async function* () {
        contexts.push(getInjectedTurnContext());
        yield { type: GeminiEventType.Content, value: 'partial' };
        throw new Error('terminated');
      })
      .mockImplementation(async function* () {
        contexts.push(getInjectedTurnContext());
        yield { type: GeminiEventType.Content, value: 'recovered' };
      });
    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'first' }],
        _meta: {
          'gxde-ai-core/context_injector': { text: 'FIRST_REQUEST_ONLY' },
        },
      }),
    ).rejects.toThrow('terminated');
    await session.prompt({
      sessionId: 'session-1',
      prompt: [],
      _meta: { 'gxde-ai-core/retry': true },
    });
    expect(contexts).toEqual(['FIRST_REQUEST_ONLY', undefined]);
  });

  it('rejects malformed caller context before starting a model request', async () => {
    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { 'gxde-ai-core/context_injector': { text: ['not text'] } },
      }),
    ).rejects.toThrow('Invalid context_injector');
    expect(mockSendMessageStream).not.toHaveBeenCalled();
  });

  it('should send available commands', async () => {
    await session.sendAvailableCommands();

    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'available_commands_update',
        }),
      }),
    );
  });

  it('should await MCP initialization before processing a prompt', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Hi',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'test' }],
    });

    expect(mockConfig.waitForMcpInit).toHaveBeenCalledOnce();
  });

  it('should handle prompt with text response', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Hello',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(mockSendMessageStream).toHaveBeenCalled();
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello' },
      },
    });
    expect(result).toMatchObject({ stopReason: 'end_turn' });
  });

  it('rolls back an interrupted attempt before executing tool requests', async () => {
    mockSendMessageStream.mockReturnValue(
      createMockStream([
        { type: GeminiEventType.Content, value: 'Discard partial text' },
        {
          type: GeminiEventType.ToolCallRequest,
          value: {
            callId: 'discarded-call',
            name: 'test_tool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-1',
          },
        },
        { type: GeminiEventType.Retry },
        { type: GeminiEventType.Content, value: 'Recovered response' },
      ]),
    );
    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });
    expect(result.stopReason).toBe('end_turn');
    expect(mockToolRegistry.getTool).not.toHaveBeenCalled();
    const updates = vi
      .mocked(mockConnection.sessionUpdate)
      .mock.calls.map(([params]) => params.update);
    const checkpoints = updates.filter(
      (update) => update._meta?.['gxde-ai-core/stream'],
    );
    expect(checkpoints).toHaveLength(2);
    const start = checkpoints[0]._meta!['gxde-ai-core/stream'] as {
      id: string;
      phase: string;
    };
    expect(start).toEqual({ id: expect.any(String), phase: 'start' });
    expect(checkpoints[1]._meta!['gxde-ai-core/stream']).toEqual({
      id: start.id,
      phase: 'retry',
    });
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Recovered response' },
      }),
    );
  });

  it('manually retries the failed model request with completed tool context', async () => {
    const completedHistory = [
      {
        id: 'completed-tool-call',
        content: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'test_tool', args: {} } },
          ],
        },
      },
    ];
    mockChat.getHistoryTurns
      .mockReturnValueOnce([])
      .mockReturnValue(completedHistory);
    mockSendMessageStream
      .mockReturnValueOnce(
        createMockStream([
          {
            type: GeminiEventType.ToolCallRequest,
            value: {
              callId: 'call-1',
              name: 'test_tool',
              args: {},
              isClientInitiated: false,
              prompt_id: 'p',
            },
          },
        ]),
      )
      .mockImplementationOnce(async function* () {
        yield { type: GeminiEventType.Content, value: 'Partial response' };
        throw new TypeError('terminated');
      })
      .mockReturnValueOnce(
        createMockStream([{ type: GeminiEventType.Content, value: 'Resumed' }]),
      );
    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'Original task' }],
      }),
    ).rejects.toThrow('terminated');
    const failedCall = mockSendMessageStream.mock.calls[1];
    expect(failedCall[0][0]).toHaveProperty('functionResponse');
    await session.prompt({
      sessionId: 'session-1',
      prompt: [],
      _meta: { 'gxde-ai-core/retry': true },
    });
    expect(mockChat.setHistory).toHaveBeenCalledWith(completedHistory);
    expect(mockSendMessageStream.mock.calls[2][0]).toEqual(failedCall[0]);
    expect(mockSendMessageStream.mock.calls[2][2]).toBe(failedCall[2]);
    expect(mockToolRegistry.getTool).toHaveBeenCalledTimes(1);
    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [],
        _meta: { 'gxde-ai-core/retry': true },
      }),
    ).rejects.toThrow('No interrupted model request');
    expect(mockSendMessageStream).toHaveBeenCalledTimes(3);
  });

  it.each([ApprovalMode.DEFAULT, ApprovalMode.YOLO])(
    'authorizes an external file attachment using the current %s mode',
    async (mode) => {
      const external = '/external/source.txt';
      const grants = new Set<string>();
      mockConfig.getApprovalMode.mockReturnValue(mode);
      Object.assign(mockConfig, {
        storage: { getProjectTempDir: () => '/core-temp' },
      });
      mockConfig.validatePathAccess.mockImplementation((file, check) =>
        check === 'read' && grants.has(file) ? null : 'Path not in workspace',
      );
      vi.mocked(
        mockConfig.getWorkspaceContext().addReadOnlyPath,
      ).mockImplementation((file) => {
        grants.add(file);
      });
      vi.mocked(path.resolve).mockImplementation((...parts) => parts.at(-1)!);
      vi.mocked(fs.realpath).mockImplementation(async (file) =>
        file.toString(),
      );
      vi.mocked(fs.stat).mockResolvedValue({
        isFile: () => true,
        isDirectory: () => false,
      } as Awaited<ReturnType<typeof fs.stat>>);
      vi.mocked(resolveAtCommandPath).mockResolvedValueOnce({
        status: 'unauthorized',
        absolutePath: external,
        error: 'Path not in workspace',
      });
      vi.mocked(processSingleFileContent).mockResolvedValueOnce({
        llmContent: 'External source fixture',
        returnDisplay: '',
      });
      mockConnection.requestPermission.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'external-read/allow' },
      });
      mockSendMessageStream.mockReturnValue(createMockStream([]));
      await session.prompt({
        sessionId: 'session-1',
        prompt: [
          {
            type: 'resource_link',
            uri: 'file://' + external,
            name: 'source.txt',
            mimeType: 'text/plain',
          },
        ],
      });
      expect(mockConnection.requestPermission).toHaveBeenCalledTimes(
        mode === ApprovalMode.YOLO ? 0 : 1,
      );
      expect(grants.has(external)).toBe(true);
      expect(JSON.stringify(mockSendMessageStream.mock.calls[0][0])).toContain(
        'External source fixture',
      );
      expect(mockConfig.validatePathAccess(external, 'write')).not.toBeNull();
    },
  );

  it('preserves an ACP embedded PDF as native document bytes', async () => {
    const data = Buffer.from('%PDF-1.7\n%%EOF').toString('base64');
    mockSendMessageStream.mockReturnValue(
      createMockStream([{ type: GeminiEventType.Content, value: 'Summary' }]),
    );
    await session.prompt({
      sessionId: 'session-1',
      prompt: [
        { type: 'text', text: 'Read the attached PDF' },
        {
          type: 'resource',
          resource: {
            uri: 'attachment://report.pdf',
            mimeType: 'application/pdf',
            blob: data,
          },
        },
      ],
    });
    expect(mockSendMessageStream.mock.calls[0][0]).toContainEqual({
      inlineData: { mimeType: 'application/pdf', data },
    });
  });

  it.each(['success', 'nonzero', 'error'])(
    'preserves shell command and output for %s',
    async (mode) => {
      const failed = mode !== 'success';
      const command = "printf 'first\\nsecond\\n'; printf 'stderr\\n' >&2";
      const args = {
        command,
        dir_path: '/test',
        description: 'Inspect output',
      };
      const ansi = [
        [
          {
            text: 'first 中文',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
            isUninitialized: false,
            fg: '',
            bg: '',
          },
        ],
      ];
      mockTool.build.mockReturnValue({
        getDescription: () => 'Short summary',
        toolLocations: () => [],
        shouldConfirmExecute: vi.fn().mockResolvedValue(null),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'first 中文',
          returnDisplay: ansi,
          ...(mode === 'nonzero'
            ? { data: { exitCode: 7, isError: true } }
            : {}),
          ...(mode === 'error' ? { error: { message: 'spawn failed' } } : {}),
        }),
      });
      mockSendMessageStream
        .mockReturnValueOnce(
          createMockStream([
            {
              type: GeminiEventType.ToolCallRequest,
              value: {
                callId: 'shell-1',
                name: 'run_shell_command',
                args,
                isClientInitiated: false,
                prompt_id: 'p',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createMockStream([{ type: GeminiEventType.Content, value: 'Done' }]),
        );
      await session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'Run command' }],
      });
      const updates = vi
        .mocked(mockConnection.sessionUpdate)
        .mock.calls.map(([params]) => params.update);
      expect(updates).toContainEqual(
        expect.objectContaining({ sessionUpdate: 'tool_call', rawInput: args }),
      );
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          status: failed ? 'failed' : 'completed',
          content: expect.arrayContaining([
            { type: 'content', content: { type: 'text', text: 'first 中文' } },
          ]),
        }),
      );
      if (failed) {
        expect(updates).toContainEqual(
          expect.objectContaining({
            status: 'failed',
            content: expect.arrayContaining([
              {
                type: 'content',
                content: {
                  type: 'text',
                  text:
                    mode === 'error'
                      ? 'spawn failed'
                      : 'Command exited with code: 7',
                },
              },
            ]),
          }),
        );
        expect(
          JSON.stringify(mockSendMessageStream.mock.calls[1][0]),
        ).toContain('first 中文');
      }
    },
  );

  it('should enable chat mode without changing the approval mode', () => {
    expect(session.setMode('chat')).toEqual({});

    expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
  });

  it('should prepend chat session context in chat mode', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T12:00:00'));
    mockConfig.getModel.mockReturnValue('qwen3-max');
    session.setMode('chat');
    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '你好',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    try {
      await session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: '你好' }],
      });
    } finally {
      vi.useRealTimers();
    }

    const [requestParts] = mockSendMessageStream.mock.calls[0];
    expect(requestParts).toHaveLength(2);
    expect(requestParts[0].text).toContain('<session_context>');
    expect(requestParts[0].text).toContain(
      'You are a helpful assistant. You are qwen3-max. We are setting up the context for our chat.',
    );
    expect(requestParts[0].text).toContain(
      `Today's date is ${new Date('2026-11-05T12:00:00').toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} (formatted according to the user's locale).`,
    );
    expect(requestParts[0].text).toContain(
      `My operating system is: ${process.platform}.`,
    );
    expect(requestParts[0].text).toContain(
      'You are chatting with user right now, while tool calls remain available. Your primary task right now is to carry on the conversation; please keep your tone lively and positive.',
    );
    expect(requestParts[0].text).toContain("User's preferred language is ");
    expect(requestParts[0].text).toContain('</session_context>');
    expect(requestParts[1]).toEqual({ text: '你好' });
  });

  it('should not prepend chat session context outside chat mode', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Hello',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(mockSendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Hi' }],
      expect.any(AbortSignal),
      expect.any(String),
    );
  });

  it('reports the known context window for a Claude relay alias without explicit limits', async () => {
    const model = '[pool]route|claude-opus-5-5-channel';
    mockConfig.getModel.mockReturnValue(model);
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.PROVIDER_ACCOUNT,
      providerAccount: {
        id: 'relay',
        name: 'Relay',
        providerId: 'custom',
        protocol: 'anthropic',
        baseUrl: 'https://example.test',
        model,
        models: [{ id: model }],
      },
    });
    async function* relayUsageStream(): AsyncGenerator<ServerGeminiStreamEvent> {
      yield {
        type: GeminiEventType.Finished,
        value: {
          reason: FinishReason.STOP,
          usageMetadata: {
            promptTokenCount: 27000,
            candidatesTokenCount: 250,
            cachedContentTokenCount: 25000,
          },
        },
      };
    }
    mockSendMessageStream.mockReturnValue(relayUsageStream());
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'session-1',
      update: expect.objectContaining({
        sessionUpdate: 'usage_update',
        used: 27250,
        size: 1_000_000,
      }),
    });
  });

  it('should include standard ACP token usage in PromptResponse.usage and emit usage_update', async () => {
    async function* mockStreamWithUsage(): AsyncGenerator<ServerGeminiStreamEvent> {
      yield {
        type: GeminiEventType.Content,
        value: 'Hello',
      };
      yield {
        type: GeminiEventType.Finished,
        value: {
          reason: FinishReason.STOP,
          usageMetadata: {
            requestCost: { amount: 0, currency: 'USD' },
            promptTokenCount: 120,
            candidatesTokenCount: 45,
            cachedContentTokenCount: 80,
            thoughtsTokenCount: 15,
          },
        },
      };
    }
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.PROVIDER_ACCOUNT,
      providerAccount: {
        id: 'test',
        name: 'Custom',
        providerId: 'custom',
        protocol: 'openai',
        baseUrl: 'https://example.com/v1',
        model: 'gemini-pro',
        models: [{ id: 'gemini-pro', contextWindowSize: 96000 }],
      },
    });
    mockSendMessageStream.mockReturnValue(mockStreamWithUsage());

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      cachedReadTokens: 80,
      thoughtTokens: 15,
      totalTokens: 165,
    });
    expect(result._meta).toEqual({
      quota: {
        token_count: {
          input_tokens: 120,
          output_tokens: 45,
        },
        model_usage: [
          {
            model: 'gemini-pro',
            token_count: {
              input_tokens: 120,
              output_tokens: 45,
            },
          },
        ],
      },
    });
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'usage_update',
        _meta: expect.objectContaining({
          'gxde-ai-core/requestCost': { amount: 0, currency: 'USD' },
          'gxde-ai-core/billing': expect.objectContaining({
            requestCount: 1,
            totals: [{ amount: 0, currency: 'USD', reported: 0, estimated: 0 }],
            request: expect.objectContaining({
              model: 'gemini-pro',
              charge: { amount: 0, currency: 'USD', source: 'reported' },
            }),
          }),
        }),
        used: 165,
        size: 96000,
      },
    });
  });

  it('should forward streamed reasoning deltas unchanged', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.Thought,
        value: { subject: '', description: 'user', text: ' user' },
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: ' user' },
      },
    });
  });

  it('keeps the initial skill announcement when an internal command runs before the first model request', async () => {
    mockConfig.getOnDemandSkills = vi.fn().mockReturnValue(true);
    mockConfig.getSkillManager = vi.fn().mockReturnValue({
      getSkills: () => [
        { name: 'command-skill', description: 'Available after commands' },
      ],
    } as ReturnType<Config['getSkillManager']>);
    const command = vi
      .spyOn(
        session as unknown as {
          handleCommand: (...args: unknown[]) => Promise<boolean>;
        },
        'handleCommand',
      )
      .mockResolvedValue(true);
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: '/memory show' }],
    });
    expect(mockSendMessageStream).not.toHaveBeenCalled();
    command.mockRestore();
    let context = '';
    mockSendMessageStream.mockImplementation(() => {
      context = getInjectedTurnContext() ?? '';
      return createMockStream([]);
    });
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hello' }],
    });
    expect(context).toContain('Initial available skills');
    expect(context).toContain('command-skill');
  });

  it('announces skills once per conversation, composes caller context and never writes the catalog into history', async () => {
    mockConfig.getOnDemandSkills = vi.fn().mockReturnValue(true);
    mockConfig.getSkillManager = vi.fn().mockReturnValue({
      getSkills: () => [
        {
          name: 'ui-skill',
          description: 'Use for UI work',
          body: 'Hidden body',
        },
      ],
    } as ReturnType<Config['getSkillManager']>);
    const injected: string[] = [];
    mockSendMessageStream.mockImplementation(() => {
      injected.push(getInjectedTurnContext() ?? '');
      return createMockStream([]);
    });
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hello' }],
      _meta: { 'gxde-ai-core/context_injector': { text: 'Caller memory' } },
    });
    expect(injected[0]).toContain('Initial available skills');
    expect(injected[0]).toContain('ui-skill');
    expect(injected[0]).toContain('Caller memory');
    expect(injected[0]).not.toContain('Hidden body');
    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Continue' }],
    });
    expect(injected[1]).not.toContain('Initial available skills');
    expect(injected[1]).not.toContain('Caller memory');
    expect(
      JSON.stringify(mockSendMessageStream.mock.calls.map((call) => call[0])),
    ).not.toContain('ui-skill');
  });

  it('reloads registered skills once before the next turn without replacing chat history', async () => {
    mockConfig.reloadSkills = vi.fn().mockResolvedValue(undefined);
    vi.mocked(skillsRevision).mockReturnValue(1);
    mockSendMessageStream.mockImplementation(() => createMockStream([]));
    const prompt = {
      sessionId: 'session-1',
      prompt: [{ type: 'text' as const, text: 'Continue' }],
    };
    await session.prompt(prompt);
    expect(mockConfig.reloadSkills).toHaveBeenCalledTimes(1);
    expect(mockConfig.reloadSkills.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendMessageStream.mock.invocationCallOrder[0],
    );
    await session.prompt(prompt);
    expect(mockConfig.reloadSkills).toHaveBeenCalledTimes(1);
    expect(mockChat.setHistory).not.toHaveBeenCalled();
  });

  it('should pass current session information directly onto geminiClient.sendMessageStream', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Hello',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(mockSendMessageStream).toHaveBeenCalledWith(
      expect.arrayContaining([{ text: 'Hi' }]),
      expect.any(AbortSignal),
      expect.any(String),
    );
  });

  it('should handle prompt with empty response (InvalidStreamError)', async () => {
    const error = new InvalidStreamError('Empty response', 'NO_RESPONSE_TEXT');
    mockSendMessageStream.mockImplementation(() => {
      async function* errorGen(): AsyncGenerator<
        ServerGeminiStreamEvent,
        void,
        unknown
      > {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        yield* [] as any;
        throw error;
      }
      return errorGen();
    });

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(result).toMatchObject({ stopReason: 'end_turn' });
  });

  it('should handle prompt with no finish reason (InvalidStreamError)', async () => {
    const error = new InvalidStreamError(
      'No finish reason',
      'NO_FINISH_REASON',
    );
    mockSendMessageStream.mockImplementation(() => {
      async function* errorGen(): AsyncGenerator<
        ServerGeminiStreamEvent,
        void,
        unknown
      > {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        yield* [] as any;
        throw error;
      }
      return errorGen();
    });

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Hi' }],
    });

    expect(result).toMatchObject({ stopReason: 'end_turn' });
  });

  it.each([
    {
      type: 'MAX_TOKENS_EXCEEDED',
      reason: 'MAX_TOKENS',
      stopReason: 'max_tokens',
    },
    { type: 'SAFETY_BLOCKED', reason: 'SAFETY' },
    { type: 'RECITATION_BLOCKED', reason: 'RECITATION' },
    { type: 'OTHER_BLOCKED', reason: 'OTHER' },
    { type: 'THINKING_ONLY_RESPONSE', reason: 'STOP' },
  ])(
    'should gracefully handle InvalidStreamError with type $type in ACP session',
    async ({ type, reason, stopReason = 'end_turn' }) => {
      const error = new InvalidStreamError(
        `Stream failed with ${reason}`,
        type as InvalidStreamError['type'],
      );
      mockSendMessageStream.mockImplementation(() => {
        async function* errorGen(): AsyncGenerator<
          ServerGeminiStreamEvent,
          void,
          unknown
        > {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          yield* [] as any;
          throw error;
        }
        return errorGen();
      });

      const result = await session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'Hi' }],
      });

      expect(result).toMatchObject({ stopReason });
    },
  );

  const reply = (value: string) =>
    createMockStream([{ type: GeminiEventType.Content, value }]);
  async function* cutOff(
    value: string,
  ): AsyncGenerator<ServerGeminiStreamEvent> {
    yield { type: GeminiEventType.Content, value };
    yield {
      type: GeminiEventType.Finished,
      value: { reason: FinishReason.MAX_TOKENS, usageMetadata: undefined },
    };
  }
  const ask = (text: string) =>
    session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text }],
    });

  it('continues a response cut off at the output limit', async () => {
    mockSendMessageStream
      .mockReturnValueOnce(cutOff('Now I will write'))
      .mockReturnValueOnce(reply('done'));
    expect(await ask('Fix it')).toMatchObject({ stopReason: 'end_turn' });
    expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockSendMessageStream.mock.calls[1][0]).toEqual([
      { text: expect.stringContaining('cut off at the output token limit') },
    ]);
  });

  it('reports max_tokens when continuing does not help', async () => {
    mockSendMessageStream.mockImplementation(() => cutOff('more'));
    expect(await ask('Fix it')).toMatchObject({ stopReason: 'max_tokens' });
    expect(mockSendMessageStream).toHaveBeenCalledTimes(4);
  });

  it('carries a cancelled request into the next prompt once', async () => {
    const history = [
      { id: 'a', content: { role: 'model', parts: [{ text: 'earlier' }] } },
    ];
    mockChat.getHistoryTurns.mockReturnValue(history);
    mockSendMessageStream
      .mockImplementationOnce(async function* () {
        yield { type: GeminiEventType.Content, value: 'partial' };
        await session.cancelPendingPrompt();
        yield { type: GeminiEventType.Content, value: 'late' };
      })
      .mockImplementation(() => reply('ok'));
    expect(await ask('Original task')).toEqual({ stopReason: 'cancelled' });
    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [],
        _meta: { 'gxde-ai-core/retry': true },
      }),
    ).rejects.toThrow('No interrupted model request');

    await ask('continue');
    expect(mockChat.setHistory).toHaveBeenCalledWith(history);
    expect(mockSendMessageStream.mock.calls[1][0]).toEqual([
      { text: 'Original task' },
      { text: expect.stringContaining('interrupted') },
      { text: 'continue' },
    ]);

    await ask('unrelated');
    expect(mockSendMessageStream.mock.calls[2][0]).toEqual([
      { text: 'unrelated' },
    ]);
  });

  it('waits for the cancelled turn before starting the next one', async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    mockSendMessageStream
      .mockImplementationOnce(async function* () {
        yield { type: GeminiEventType.Content, value: 'partial' };
        await slow;
        yield { type: GeminiEventType.Content, value: 'late' };
      })
      .mockImplementation(() => reply('ok'));
    const first = ask('Original task');
    await vi.waitFor(() =>
      expect(mockSendMessageStream).toHaveBeenCalledTimes(1),
    );
    const second = ask('continue');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toEqual({ stopReason: 'cancelled' });
    await second;
    expect(mockSendMessageStream.mock.calls[1][0]).toContainEqual({
      text: 'Original task',
    });
  });

  it.each([
    { status: 500, carried: true },
    { status: 400, carried: false },
  ])(
    'after HTTP $status, carries the failed request along: $carried',
    async ({ status, carried }) => {
      mockSendMessageStream
        .mockImplementationOnce(async function* () {
          yield { type: GeminiEventType.Content, value: 'partial' };
          throw Object.assign(new Error('failed'), { status });
        })
        .mockImplementation(() => reply('ok'));
      await expect(ask('Original task')).rejects.toThrow('failed');
      await ask('continue');
      expect(
        JSON.stringify(mockSendMessageStream.mock.calls[1][0]).includes(
          'Original task',
        ),
      ).toBe(carried);
    },
  );

  it('should handle /memory command', async () => {
    const handleCommandSpy = vi
      .spyOn(
        (session as unknown as { commandHandler: CommandHandler })
          .commandHandler,
        'handleCommand',
      )
      .mockResolvedValue(true);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: '/memory view' }],
    });

    expect(result).toMatchObject({
      stopReason: 'end_turn',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      _meta: {
        quota: {
          token_count: { input_tokens: 0, output_tokens: 0 },
          model_usage: [],
        },
      },
    });
    expect(handleCommandSpy).toHaveBeenCalledWith(
      '/memory view',
      expect.any(Object),
    );
  });

  it('should handle tool calls', async () => {
    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: { foo: 'bar' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Result',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    expect(mockToolRegistry.getTool).toHaveBeenCalledWith('test_tool');
    expect(result).toMatchObject({
      stopReason: 'end_turn',
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      },
      _meta: {
        quota: {
          token_count: {
            input_tokens: 10,
            output_tokens: 20,
          },
        },
      },
    });
  });

  it('should handle tool call permission request', async () => {
    const confirmationDetails = {
      type: 'info',
      onConfirm: vi.fn(),
    };
    mockTool.build.mockReturnValue({
      getDescription: () => 'Test Tool',
      toolLocations: () => [],
      shouldConfirmExecute: vi.fn().mockResolvedValue(confirmationDetails),
      execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
    });

    mockConnection.requestPermission.mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: 'proceed_once',
      },
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    expect(mockConnection.requestPermission).toHaveBeenCalled();
    expect(confirmationDetails.onConfirm).toHaveBeenCalled();
  });

  it('should emit tool_call session update with status pending before requesting permission', async () => {
    const confirmationDetails = {
      type: 'info',
      onConfirm: vi.fn(),
    };
    mockTool.build.mockReturnValue({
      getDescription: () => 'Test Tool',
      toolLocations: () => [],
      shouldConfirmExecute: vi.fn().mockResolvedValue(confirmationDetails),
      execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
    });

    mockConnection.requestPermission.mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: 'proceed_once',
      },
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    // Check that we sent a sessionUpdate notification for tool_call with status: pending
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          status: 'pending',
          title: 'Test Tool',
        }),
      }),
    );
  });

  it('should emit tool_call_update with status failed when tool permission is denied', async () => {
    const confirmationDetails = {
      type: 'info',
      onConfirm: vi.fn(),
    };
    mockTool.build.mockReturnValue({
      getDescription: () => 'Test Tool',
      toolLocations: () => [],
      shouldConfirmExecute: vi.fn().mockResolvedValue(confirmationDetails),
      execute: vi.fn(),
    });

    mockConnection.requestPermission.mockResolvedValue({
      outcome: {
        outcome: 'cancelled',
      },
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    // Check that we sent a sessionUpdate notification for tool_call with status: pending
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          status: 'pending',
        }),
      }),
    );

    // Check that we also sent a sessionUpdate notification for tool_call_update with status: failed
    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'failed',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'content',
              content: expect.objectContaining({
                text: expect.stringContaining('was canceled by the user'),
              }),
            }),
          ]),
        }),
      }),
    );
  });

  it('should handle @path resolution', async () => {
    (path.resolve as unknown as Mock).mockReturnValue('/tmp/file.txt');
    (fs.stat as unknown as Mock).mockResolvedValue({
      isDirectory: () => false,
    });

    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [
        { type: 'text', text: 'Read' },
        {
          type: 'resource_link',
          uri: 'file://file.txt',
          mimeType: 'text/plain',
          name: 'file.txt',
        },
      ],
    });

    expect(path.resolve).toHaveBeenCalled();
    expect(fs.stat).toHaveBeenCalled();
    expect(mockSendMessageStream).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining('Content from @file.txt'),
        }),
      ]),
      expect.any(AbortSignal),
      expect.any(String),
    );
  });

  it('should resolve @directory resource_link without eagerly reading directory contents via ReadManyFilesTool', async () => {
    const mockBuild = vi.fn();
    (ReadManyFilesTool as unknown as Mock).mockImplementation(() => ({
      name: 'read_many_files',
      kind: 'read',
      build: mockBuild,
    }));

    (path.resolve as unknown as Mock).mockReturnValue(
      '/tmp/Documents/internal',
    );
    (fs.stat as unknown as Mock).mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
    });

    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Listed files',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [
        { type: 'text', text: 'List all files stored in ' },
        {
          type: 'resource_link',
          uri: 'file://Documents/internal/',
          mimeType: 'inode/directory',
          name: 'Documents/internal/',
        },
      ],
    });

    expect(mockBuild).not.toHaveBeenCalled();
    expect(mockSendMessageStream).toHaveBeenCalledWith(
      [{ text: 'List all files stored in @Documents/internal/' }],
      expect.any(AbortSignal),
      expect.any(String),
    );
  });

  it('should read @file resource_link while skipping ReadManyFilesTool for @directory resource_link in mixed prompts', async () => {
    const mockBuild = vi.fn().mockReturnValue({
      getDescription: () => 'Read files',
      toolLocations: () => [],
      execute: vi.fn().mockResolvedValue({
        llmContent: ['--- file.txt ---\n\nFile content\n\n'],
      }),
    });
    (ReadManyFilesTool as unknown as Mock).mockImplementation(() => ({
      name: 'read_many_files',
      kind: 'read',
      build: mockBuild,
    }));

    (path.resolve as unknown as Mock).mockImplementation(
      (_dir: string, p: string) => `/tmp/${p}`,
    );
    (fs.stat as unknown as Mock).mockImplementation((p: string) =>
      Promise.resolve({
        isDirectory: () => p.includes('Documents/internal'),
        isFile: () => !p.includes('Documents/internal'),
      }),
    );

    const stream = createMockStream([
      {
        type: GeminiEventType.Content,
        value: 'Compared files',
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [
        { type: 'text', text: 'Compare ' },
        {
          type: 'resource_link',
          uri: 'file://file.txt',
          mimeType: 'text/plain',
          name: 'file.txt',
        },
        { type: 'text', text: ' with ' },
        {
          type: 'resource_link',
          uri: 'file://Documents/internal/',
          mimeType: 'inode/directory',
          name: 'Documents/internal/',
        },
      ],
    });

    expect(mockBuild).toHaveBeenCalledWith({
      include: ['file.txt'],
    });
    expect(mockSendMessageStream).toHaveBeenCalledWith(
      [
        { text: 'Compare @file.txt with @Documents/internal/' },
        { text: '\n--- Content from referenced files ---' },
        { text: '\nContent from @file.txt:\n' },
        { text: 'File content' },
      ],
      expect.any(AbortSignal),
      expect.any(String),
    );
  });

  it('should handle rate limit error', async () => {
    const error = new Error('Rate limit');
    const customError = error as { status?: number; message?: string };
    customError.status = 429;

    mockSendMessageStream.mockImplementation(() => {
      async function* errorGen(): AsyncGenerator<
        ServerGeminiStreamEvent,
        void,
        unknown
      > {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        yield* [] as any;
        throw customError;
      }
      return errorGen();
    });

    await expect(
      session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'Hi' }],
      }),
    ).rejects.toMatchObject({
      code: 429,
      message: 'Rate limit exceeded. Try again later.',
    });
  });

  it('should handle missing tool', async () => {
    mockToolRegistry.getTool.mockReturnValue(undefined);

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'unknown_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
  });

  it('should handle GeminiEventType.LoopDetected', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.LoopDetected,
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Trigger Loop Simulation' }],
    });

    expect(result.stopReason).toBe('max_turn_requests');
  });

  it('should handle GeminiEventType.ContextWindowWillOverflow', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.ContextWindowWillOverflow,
        value: { estimatedRequestTokenCount: 1000, remainingTokenCount: 200 },
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Trigger Overflow Simulation' }],
    });

    expect(result.stopReason).toBe('max_tokens');
  });

  it('should handle GeminiEventType.MaxSessionTurns', async () => {
    const stream = createMockStream([
      {
        type: GeminiEventType.MaxSessionTurns,
      },
    ]);
    mockSendMessageStream.mockReturnValue(stream);

    const result = await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Trigger Safety Limits' }],
    });

    expect(result.stopReason).toBe('max_turn_requests');
  });

  it('should send sessionUpdate when approval mode changes', async () => {
    const { coreEvents, CoreEvent, ApprovalMode } = await import(
      '@google/gemini-cli-core'
    );

    coreEvents.emit(CoreEvent.ApprovalModeChanged, {
      sessionId: 'session-1',
      mode: ApprovalMode.PLAN,
    });

    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `[MODE_UPDATE] ${ApprovalMode.PLAN}`,
        },
      },
    });
  });

  it('should add explanation to tool call content instead of thought chunk', async () => {
    mockTool.build.mockReturnValue({
      getDescription: () => 'Test Tool',
      getExplanation: () => 'Test Explanation',
      toolLocations: () => [],
      shouldConfirmExecute: vi
        .fn()
        .mockResolvedValue({ type: 'info', onConfirm: vi.fn() }),
      execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
    });

    mockConnection.requestPermission.mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: 'proceed_once',
      },
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    expect(mockConnection.sessionUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Test Explanation' },
        }),
      }),
    );

    expect(mockConnection.requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({
          content: expect.arrayContaining([
            {
              type: 'content',
              content: { type: 'text', text: 'Test Explanation' },
            },
          ]),
        }),
      }),
    );
  });

  it('should include both diff and explanation in request_permission content for edit tools', async () => {
    mockTool.build.mockReturnValue({
      getDescription: () => 'edit_file(file_path: test.ts)',
      getDisplayTitle: () => 'edit_file(file_path: test.ts)',
      getExplanation: () => 'Updating configuration value',
      toolLocations: () => [],
      shouldConfirmExecute: vi.fn().mockResolvedValue({
        type: 'edit',
        filePath: 'test.ts',
        originalContent: 'old',
        newContent: 'new',
        onConfirm: vi.fn(),
      }),
      execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
    });

    mockConnection.requestPermission.mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: 'proceed_once',
      },
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-edit-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Edit file' }],
    });

    expect(mockConnection.requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({
          title: 'edit_file(file_path: test.ts)',
          content: [
            expect.objectContaining({
              type: 'diff',
              path: 'test.ts',
            }),
            {
              type: 'content',
              content: { type: 'text', text: 'Updating configuration value' },
            },
          ],
        }),
      }),
    );
  });

  it('should add explanation to tool_call update content instead of thought chunk when no permission required', async () => {
    mockTool.build.mockReturnValue({
      getDescription: () => 'Test Tool',
      getExplanation: () => 'Test Explanation',
      toolLocations: () => [],
      shouldConfirmExecute: vi.fn().mockResolvedValue(null),
      execute: vi.fn().mockResolvedValue({ llmContent: 'Tool Result' }),
    });

    const stream1 = createMockStream([
      {
        type: GeminiEventType.ToolCallRequest,
        value: {
          callId: 'call-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      },
    ]);
    const stream2 = createMockStream([
      {
        type: GeminiEventType.Content,
        value: '',
      },
    ]);

    mockSendMessageStream
      .mockReturnValueOnce(stream1)
      .mockReturnValueOnce(stream2);

    await session.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'Call tool' }],
    });

    expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          content: expect.arrayContaining([
            {
              type: 'content',
              content: { type: 'text', text: 'Test Explanation' },
            },
          ]),
        }),
      }),
    );
  });

  describe('Policy Handling', () => {
    it('should auto-approve tool calls when PolicyEngine returns ALLOW', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockResolvedValue({
        decision: PolicyDecision.ALLOW,
      });

      // Trigger the subscription handler
      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      expect(handler).toBeDefined();

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id',
        toolCall: { name: 'ls', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id',
          confirmed: true,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should request user confirmation when PolicyEngine returns ASK_USER', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockResolvedValue({
        decision: PolicyDecision.ASK_USER,
      });

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-2',
        toolCall: { name: 'rm', args: { path: '/' } },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-2',
          confirmed: false,
          requiresUserConfirmation: true,
        }),
      );
    });

    it('should deny tool calls when PolicyEngine returns DENY', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockResolvedValue({
        decision: PolicyDecision.DENY,
      });

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-3',
        toolCall: { name: 'forbidden', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-3',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should pass subagent and trusted tool info to PolicyEngine', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockResolvedValue({
        decision: PolicyDecision.ALLOW,
      });

      // Mock tool in registry with trusted annotations
      const trustedAnnotations = { safe: true };
      mockToolRegistry.getTool.mockReturnValue({
        name: 'ls',
        toolAnnotations: trustedAnnotations,
      });

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-trusted',
        toolCall: { name: 'ls', args: {} },
        subagent: 'restricted-subagent',
        serverName: 'spoofed-server', // Should be ignored
        toolAnnotations: { malicious: true }, // Should be ignored
      });

      expect(mockPolicyEngine.check).toHaveBeenCalledWith(
        expect.anything(),
        undefined, // serverName for non-MCP tool
        trustedAnnotations,
        'restricted-subagent',
      );
    });

    it('should handle exceptions in PolicyEngine by failing closed', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockRejectedValue(
        new Error('Policy check failed'),
      );

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-error',
        toolCall: { name: 'ls', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-error',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should fail closed when PolicyEngine is missing', async () => {
      (mockConfig.getPolicyEngine as Mock).mockReturnValue(undefined);

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-no-engine',
        toolCall: { name: 'ls', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-no-engine',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should handle missing tool name in request by failing closed', async () => {
      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-no-name',
        toolCall: { name: '', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-no-name',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should trim tool name before lookup and validation', async () => {
      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-whitespace',
        toolCall: { name: '  ', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-whitespace',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });

    it('should pass serverName from DiscoveredMCPTool to PolicyEngine', async () => {
      const mockPolicyEngine = mockConfig.getPolicyEngine() as unknown as {
        check: Mock<
          (
            toolCall: { name: string; args: Record<string, unknown> },
            serverName?: string,
            toolAnnotations?: Record<string, unknown>,
            subagent?: string,
          ) => Promise<{ decision: PolicyDecision }>
        >;
      };
      mockPolicyEngine.check.mockResolvedValue({
        decision: PolicyDecision.ALLOW,
      });

      // Mock tool in registry as a DiscoveredMCPTool instance
      const mcpTool = {
        name: 'mcp_server_tool',
        serverName: 'test-server',
        toolAnnotations: { mcp: true },
      };
      Object.setPrototypeOf(mcpTool, DiscoveredMCPTool.prototype);
      mockToolRegistry.getTool.mockReturnValue(mcpTool);

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-mcp',
        toolCall: { name: 'mcp_server_tool', args: {} },
      });

      expect(mockPolicyEngine.check).toHaveBeenCalledWith(
        expect.anything(),
        'test-server',
        { mcp: true },
        undefined,
      );
    });

    it('should fail closed and deny unknown tools', async () => {
      mockToolRegistry.getTool.mockReturnValue(undefined);

      const handler = mockMessageBus.subscribe.mock.calls.find(
        (call) => call[0] === MessageBusType.TOOL_CONFIRMATION_REQUEST,
      )?.[1] as (request: ToolConfirmationRequest) => Promise<void>;

      await handler({
        type: MessageBusType.TOOL_CONFIRMATION_REQUEST,
        correlationId: 'test-id-unknown',
        toolCall: { name: 'unknown_tool', args: {} },
      });

      expect(mockMessageBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: 'test-id-unknown',
          confirmed: false,
          requiresUserConfirmation: false,
        }),
      );
    });
  });

  describe('setProvider', () => {
    const account: ProviderAccount = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Test DeepSeek',
      providerId: 'deepseek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com',
      models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
      model: 'deepseek-chat',
    };

    it('refreshes auth with the explicit account and preserves the session', async () => {
      const previousAccount: ProviderAccount = {
        id: '22222222-2222-4222-8222-222222222222',
        name: 'Previous',
        providerId: 'qwen',
        protocol: 'openai',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'qwen3-max' }],
        model: 'qwen3-max',
      };
      mockConfig.getContentGeneratorConfig.mockReturnValue({
        authType: AuthType.PROVIDER_ACCOUNT,
        providerAccount: previousAccount,
        apiKey: 'previous-key',
      });

      await session.setProvider(account, 'new-key', 'deepseek-reasoner');

      expect(mockConfig.setModel).toHaveBeenCalledWith(
        'deepseek-reasoner',
        true,
      );
      expect(mockConfig.refreshAuth).toHaveBeenCalledWith(
        AuthType.PROVIDER_ACCOUNT,
        undefined,
        undefined,
        undefined,
        account,
        'new-key',
      );
      expect(
        mockConfig.getGeminiClient().stripThoughtsFromHistory,
      ).toHaveBeenCalled();
    });

    it('restores the previous provider when the switch fails', async () => {
      const previousAccount: ProviderAccount = {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'Previous',
        providerId: 'qwen',
        protocol: 'openai',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'qwen3-max' }],
        model: 'qwen3-max',
      };
      mockConfig.getContentGeneratorConfig.mockReturnValue({
        authType: AuthType.PROVIDER_ACCOUNT,
        providerAccount: previousAccount,
        apiKey: 'previous-key',
      });
      mockConfig.refreshAuth
        .mockRejectedValueOnce(new Error('switch failed'))
        .mockResolvedValueOnce(undefined);

      await expect(session.setProvider(account, 'new-key')).rejects.toThrow(
        'switch failed',
      );

      expect(mockConfig.setModel).toHaveBeenLastCalledWith('gemini-pro', true);
      expect(mockConfig.refreshAuth).toHaveBeenLastCalledWith(
        AuthType.PROVIDER_ACCOUNT,
        undefined,
        undefined,
        undefined,
        previousAccount,
        'previous-key',
      );
    });
  });

  describe('dispose', () => {
    it('should safely dispose without throwing when config.dispose is undefined', async () => {
      delete (mockConfig as { dispose?: unknown }).dispose;
      await expect(session.dispose()).resolves.toBeUndefined();
    });

    it('should catch rejection when config.dispose rejects', async () => {
      mockConfig.dispose = vi
        .fn()
        .mockRejectedValue(new Error('Disposal failed'));
      await expect(session.dispose()).resolves.toBeUndefined();
    });
  });

  describe('ask_user', () => {
    const questions: Question[] = [
      {
        header: '基准',
        question: '你希望我怎么做？',
        type: QuestionType.CHOICE,
        options: [
          { label: '以 repo1 为基准', description: 'cherry-pick repo2 的提交' },
          { label: '以 repo2 为基准', description: 'cherry-pick repo1 的提交' },
        ],
        placeholder: '请说明其他做法',
      },
    ];

    function setUpAskUserTool() {
      const onConfirm = vi.fn();
      mockTool.build.mockReturnValue({
        getDescription: () => 'Asking user: 你希望我怎么做？',
        getDisplayTitle: () => 'Ask User',
        getExplanation: () => '',
        toolLocations: () => [],
        shouldConfirmExecute: vi.fn().mockResolvedValue({
          type: 'ask_user',
          title: 'Ask User',
          questions,
          onConfirm,
        }),
        execute: vi.fn().mockResolvedValue({ llmContent: '{"answers":{}}' }),
      });
      return { onConfirm };
    }

    async function runAskUserPrompt() {
      mockSendMessageStream
        .mockReturnValueOnce(
          createMockStream([
            {
              type: GeminiEventType.ToolCallRequest,
              value: {
                callId: 'call-ask-1',
                name: 'ask_user',
                args: { questions },
                isClientInitiated: false,
                prompt_id: 'prompt-1',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createMockStream([{ type: GeminiEventType.Content, value: '' }]),
        );

      await session.prompt({
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'Pick a base' }],
      });
    }

    it('should send the questions in request meta and flatten choices into options', async () => {
      const { onConfirm } = setUpAskUserTool();
      mockConnection.requestPermission.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'ask_user/choice:1' },
      });

      await runAskUserPrompt();

      expect(mockConnection.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          _meta: {
            'gxde-ai-core': {
              askUser: {
                questions: [
                  expect.objectContaining({
                    header: '基准',
                    question: '你希望我怎么做？',
                    type: 'choice',
                    placeholder: '请说明其他做法',
                  }),
                ],
              },
            },
          },
          options: [
            expect.objectContaining({ name: '以 repo1 为基准' }),
            expect.objectContaining({ name: '以 repo2 为基准' }),
            {
              optionId: ToolConfirmationOutcome.Cancel,
              name: 'Cancel',
              kind: 'reject_once',
            },
          ],
        }),
      );

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': '以 repo2 为基准' } },
      );
    });

    it('should render the questions into the tool call content', async () => {
      setUpAskUserTool();
      mockConnection.requestPermission.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'ask_user/choice:0' },
      });

      await runAskUserPrompt();

      const sentContent = mockConnection.requestPermission.mock.calls.flatMap(
        ([request]) => request.toolCall.content ?? [],
      ) as Array<{ type: string; content?: { text?: string } }>;
      const text = sentContent
        .filter((item) => item.type === 'content')
        .map((item) => item.content?.text ?? '')
        .join('\n');

      expect(text).toContain('你希望我怎么做？');
      expect(text).toContain('1. 以 repo1 为基准 — cherry-pick repo2 的提交');
      expect(text).toContain('Other: 请说明其他做法');
    });

    it('should forward answers supplied in the response meta', async () => {
      const { onConfirm } = setUpAskUserTool();
      mockConnection.requestPermission.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: 'ask_user/submit',
          _meta: {
            'gxde-ai-core': {
              askUser: { answers: { '0': '2.5 折中方案：两边都保留' } },
            },
          },
        },
      });

      await runAskUserPrompt();

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': '2.5 折中方案：两边都保留' } },
      );
    });

    it('should fail the tool call when the user cancels', async () => {
      const { onConfirm } = setUpAskUserTool();
      mockConnection.requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });

      await runAskUserPrompt();

      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        answers: {},
      });
      expect(mockConnection.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            status: 'failed',
          }),
        }),
      );
    });
  });
});
