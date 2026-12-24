/**
 * @license
 * Copyright 2026 Google LLC
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { skillsRevision } from './acpSkills.js';
import { authorizeExternalRead } from './externalReadAccess.js';
import {
  UsageLedger,
  context_injector,
  getInjectedTurnContext,
  skillDiscoveryContext,
  WRITE_TODOS_TOOL_NAME,
  AGENT_TOOL_NAME,
  isSubagentProgress,
  type ToolCallsUpdateMessage,
  WorkspaceRewind,
  type ApprovalMode,
  type ConversationRecord,
  type ThoughtSummary,
  CoreToolCallStatus,
  coreEvents,
  CoreEvent,
  type ApprovalModeChangedPayload,
  logToolCall,
  convertToFunctionResponse,
  ToolConfirmationOutcome,
  getErrorStatus,
  isContextWindowExceededError,
  DiscoveredMCPTool,
  ToolCallEvent,
  debugLogger,
  ReadManyFilesTool,
  LS_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  partListUnionToString,
  type AgentLoopContext,
  updatePolicy,
  getErrorMessage,
  type FilterFilesOptions,
  isTextPart,
  GeminiEventType,
  type ToolCallRequestInfo,
  type GeminiChat,
  type ToolResult,
  isWithinRoot,
  processSingleFileContent,
  isNodeError,
  REFERENCE_CONTENT_START,
  InvalidStreamError,
  MessageBusType,
  PolicyDecision,
  type ToolConfirmationRequest,
  resolveAtCommandPath,
  type ResolvedAtCommandPath,
  tokenLimit,
  AuthType,
  type ProviderAccount,
  type ReasoningEffort,
  getChatEnvironmentContext,
} from '@google/gemini-cli-core';
import * as acp from '@agentclientprotocol/sdk';
import { FinishReason, type Part, type FunctionCall } from '@google/genai';
import type { LoadedSettings } from '../config/settings.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CommandHandler } from './acpCommandHandler.js';
import {
  toToolCallContent,
  toPermissionOptions,
  toAcpToolKind,
  buildAvailableModes,
  RequestPermissionResponseSchema,
  toAskUserMeta,
  toAskUserPermissionOptions,
  formatAskUserQuestions,
  parseAskUserResponse,
} from './acpUtils.js';
import { z } from 'zod';
import { getAcpErrorMessage } from './acpErrors.js';

const StructuredErrorSchema = z.object({
  status: z.number().optional(),
  message: z.string().optional(),
});

const CHAT_MODE_ID = 'chat';

/** How long a new prompt waits for the turn it replaces to wind down. */
const CANCEL_SETTLE_MS = 10_000;
const MAX_TRUNCATED_CONTINUATIONS = 3;
const TRUNCATED_NOTE =
  'Your previous response was cut off at the output token limit. Continue exactly where it stopped, without repeating it. A tool call that was cut off did not run: issue it again in smaller pieces, for example by writing a large file in several steps.';
const INTERRUPTED_NOTE =
  '[The previous turn was interrupted here, before it finished. The user now says:]\n\n';

/** The provider refused the content itself, so sending it again cannot work. */
function isRejectedRequest(error: unknown): boolean {
  const status =
    error instanceof acp.RequestError ? error.code : getErrorStatus(error);
  return (
    (status !== undefined && [400, 413, 422].includes(status)) ||
    isContextWindowExceededError(error)
  );
}

// Handle streamed thinking for GXDE AI See
function thoughtChunk(thought: ThoughtSummary): string {
  return thought.text ?? `**${thought.subject}**\n${thought.description}`;
}

export class Session {
  private readonly billing = new UsageLedger();

  getBilling() {
    return this.billing.snapshot();
  }

  private rewindTurn?: { journal: WorkspaceRewind; id: string; turn: number };
  private readonly childApprovals = new Set<string>();
  private readonly deniedExternalReads = new Set<string>();
  private pendingPrompt: AbortController | null = null;
  // A registration may race with session creation after initial discovery.
  private loadedSkillsRevision = -1;
  private skillsAnnounced = false;
  private failedRequest?: {
    parts: Part[];
    history: ReturnType<GeminiChat['getHistoryTurns']>;
    promptId: string;
    /** Cancelled on purpose: a new message resumes it, a bare retry does not. */
    cancelled?: boolean;
    /** Rejected by the provider: can be retried, but not carried along. */
    rejected?: boolean;
  };
  private readonly superseded = new WeakSet<AbortController>();
  private runningPrompt: Promise<unknown> = Promise.resolve();
  private runningController?: AbortController;
  private commandHandler = new CommandHandler();
  private callIdCounter = 0;
  private currentModeId: acp.SessionModeId;
  private readonly disposeController = new AbortController();

  private generateCallId(name: string): string {
    return `${name}-${Date.now()}-${++this.callIdCounter}`;
  }

  constructor(
    private readonly id: string,
    private readonly chat: GeminiChat,
    private readonly context: AgentLoopContext,
    private readonly connection: acp.AgentSideConnection,
    private readonly settings: LoadedSettings,
  ) {
    this.currentModeId = this.context.config.getApprovalMode();

    coreEvents.on(
      CoreEvent.ApprovalModeChanged,
      this.handleApprovalModeChanged,
    );

    this.context.config
      .getMessageBus()
      ?.subscribe(MessageBusType.TOOL_CALLS_UPDATE, this.handleChildToolCalls, {
        signal: this.disposeController.signal,
      });

    // Subscribe to tool confirmation requests to handle policy checks (e.g. auto-allowing safe shell commands)
    this.context.config
      .getMessageBus()
      ?.subscribe(
        MessageBusType.TOOL_CONFIRMATION_REQUEST,
        this.handleToolConfirmationRequest,
        { signal: this.disposeController.signal },
      );
  }

  private handleChildToolCalls = async (message: ToolCallsUpdateMessage) => {
    const bus = this.context.config.getMessageBus();
    if (!bus || !this.pendingPrompt || this.pendingPrompt.signal.aborted)
      return;
    for (const call of message.toolCalls) {
      if (
        call.status !== CoreToolCallStatus.AwaitingApproval ||
        !call.correlationId ||
        this.childApprovals.has(call.correlationId)
      )
        continue;
      const correlationId = call.correlationId;
      this.childApprovals.add(correlationId);
      try {
        const details = call.confirmationDetails;
        const questions =
          details.type === 'ask_user' ? details.questions : undefined;
        const content: acp.ToolCallContent[] =
          details.type === 'edit'
            ? [
                {
                  type: 'diff',
                  path: details.filePath,
                  oldText: details.originalContent,
                  newText: details.newContent,
                },
              ]
            : [
                {
                  type: 'content',
                  content: { type: 'text', text: details.title },
                },
              ];
        const response = RequestPermissionResponseSchema.parse(
          await this.connection.requestPermission({
            sessionId: this.id,
            toolCall: {
              toolCallId: call.request.callId,
              title: call.invocation.getDescription(),
              kind: toAcpToolKind(call.tool.kind),
              content,
              rawInput: call.request.args,
            },
            options: questions
              ? toAskUserPermissionOptions(questions)
              : toPermissionOptions(
                  details,
                  this.context.config,
                  this.settings.merged.security.enablePermanentToolApproval,
                ),
            ...(questions ? { _meta: toAskUserMeta(questions) } : {}),
          }),
        );
        const answer = questions
          ? parseAskUserResponse(response, questions)
          : undefined;
        const outcome =
          answer?.outcome ??
          (response.outcome.outcome === 'cancelled'
            ? ToolConfirmationOutcome.Cancel
            : z
                .nativeEnum(ToolConfirmationOutcome)
                .parse(response.outcome.optionId));
        await bus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId,
          confirmed: outcome !== ToolConfirmationOutcome.Cancel,
          outcome,
          ...(answer ? { payload: { answers: answer.answers } } : {}),
        });
      } catch (error) {
        debugLogger.warn('Subagent approval failed', getAcpErrorMessage(error));
        await bus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId,
          confirmed: false,
          outcome: ToolConfirmationOutcome.Cancel,
        });
      }
      // Keep resolved correlation IDs until this ACP session is disposed. Scheduler
      // snapshots can repeat AwaitingApproval before its response is consumed.
    }
  };

  private handleToolConfirmationRequest = async (
    request: ToolConfirmationRequest,
  ) => {
    try {
      const policyEngine = this.context.config.getPolicyEngine?.();
      const messageBus = this.context.config.getMessageBus();

      if (!messageBus) {
        return;
      }

      if (!policyEngine) {
        debugLogger.warn(
          'Policy engine missing. Denying tool confirmation request.',
        );
        await messageBus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: request.correlationId,
          confirmed: false,
          requiresUserConfirmation: false,
        });
        return;
      }

      const toolName = request.toolCall.name?.trim();
      if (!toolName) {
        debugLogger.warn(
          'Tool confirmation request missing tool name. Denying.',
        );
        await messageBus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: request.correlationId,
          confirmed: false,
          requiresUserConfirmation: false,
        });
        return;
      }

      const tool = this.context.toolRegistry.getTool(toolName);
      if (!tool) {
        debugLogger.warn(
          `Tool confirmation request for unknown tool: ${toolName}. Denying.`,
        );
        await messageBus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: request.correlationId,
          confirmed: false,
          requiresUserConfirmation: false,
        });
        return;
      }

      const serverName =
        tool instanceof DiscoveredMCPTool ? tool.serverName : undefined;
      const toolAnnotations = tool.toolAnnotations;

      const result = await policyEngine.check(
        request.toolCall,
        serverName,
        toolAnnotations,
        request.subagent,
      );

      await messageBus.publish({
        type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
        correlationId: request.correlationId,
        confirmed: result.decision === PolicyDecision.ALLOW,
        requiresUserConfirmation: result.decision === PolicyDecision.ASK_USER,
      });
    } catch (error) {
      debugLogger.error('Error handling tool confirmation request:', error);
      // Fail closed on exception
      await this.context.config.getMessageBus()?.publish({
        type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
        correlationId: request.correlationId,
        confirmed: false,
        requiresUserConfirmation: false,
      });
    }
  };

  private handleApprovalModeChanged = (payload: ApprovalModeChangedPayload) => {
    if (payload.sessionId === this.id) {
      void this.sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `[MODE_UPDATE] ${payload.mode}`,
        },
      });
    }
  };

  async dispose(): Promise<void> {
    this.childApprovals.clear();
    coreEvents.off(
      CoreEvent.ApprovalModeChanged,
      this.handleApprovalModeChanged,
    );
    this.disposeController.abort();
    if (this.context.config?.dispose) {
      try {
        await this.context.config.dispose();
      } catch (err) {
        debugLogger.error(`Error disposing config: ${err}`);
      }
    }
  }

  async cancelPendingPrompt(): Promise<void> {
    if (!this.pendingPrompt) {
      throw new Error('Not currently generating');
    }

    this.pendingPrompt.abort();
    this.pendingPrompt = null;
  }

  setMode(modeId: acp.SessionModeId): acp.SetSessionModeResponse {
    const availableModes = buildAvailableModes(
      this.context.config.isPlanEnabled(),
    );
    const mode = availableModes.find((m) => m.id === modeId);
    if (!mode) {
      throw new Error(`Invalid or unavailable mode: ${modeId}`);
    }

    this.currentModeId = mode.id;
    if (mode.id !== CHAT_MODE_ID) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      this.context.config.setApprovalMode(mode.id as ApprovalMode);
    }
    return {};
  }

  private getAvailableCommands() {
    return this.commandHandler.getAvailableCommands();
  }

  async sendAvailableCommands(): Promise<void> {
    const availableCommands = this.getAvailableCommands().map((command) => ({
      name: command.name,
      description: command.description,
    }));

    await this.sendUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands,
    });
  }

  setReasoningEffort(effort: ReasoningEffort | null): void {
    this.context.config.setReasoningEffort(
      effort ?? this.settings.merged.model?.reasoningEffort,
    );
  }

  setModel(modelId: acp.ModelId): acp.SetSessionModelResponse {
    this.context.config.setModel(modelId);
    return {};
  }

  async setProvider(
    account: ProviderAccount,
    apiKey: string,
    model?: string,
  ): Promise<acp.SetSessionModelResponse> {
    const previousConfig = this.context.config.getContentGeneratorConfig();
    const previousModel = this.context.config.getModel();
    const nextModel = model ?? account.model;

    try {
      this.context.config.setModel(nextModel, true);
      await this.context.config.refreshAuth(
        AuthType.PROVIDER_ACCOUNT,
        undefined,
        undefined,
        undefined,
        account,
        apiKey,
      );
      // Provider adapters may use incompatible thought signatures.
      this.context.config.getGeminiClient().stripThoughtsFromHistory();
      return {};
    } catch (error) {
      this.context.config.setModel(previousModel, true);
      try {
        if (
          previousConfig?.authType === AuthType.PROVIDER_ACCOUNT &&
          previousConfig.providerAccount &&
          previousConfig.apiKey
        ) {
          await this.context.config.refreshAuth(
            AuthType.PROVIDER_ACCOUNT,
            undefined,
            undefined,
            undefined,
            previousConfig.providerAccount,
            previousConfig.apiKey,
          );
        } else if (previousConfig?.authType) {
          await this.context.config.refreshAuth(
            previousConfig.authType,
            previousConfig.apiKey,
            previousConfig.baseUrl,
            previousConfig.customHeaders,
          );
        }
      } catch (rollbackError) {
        debugLogger.error(
          `Failed to restore the previous provider: ${getErrorMessage(rollbackError)}`,
        );
      }
      throw error;
    }
  }

  async streamHistory(messages: ConversationRecord['messages']): Promise<void> {
    for (const msg of messages) {
      const contentString = partListUnionToString(msg.content);

      if (msg.type === 'user') {
        if (contentString.trim()) {
          await this.sendUpdate({
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: contentString },
          });
        }
      } else if (msg.type === 'gemini') {
        // Thoughts
        if (msg.thoughts) {
          for (const thought of msg.thoughts) {
            const thoughtText = thoughtChunk(thought);
            await this.sendUpdate({
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: thoughtText },
            });
          }
        }

        // Message text
        if (contentString.trim()) {
          await this.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: contentString },
          });
        }

        // Tool calls
        if (msg.toolCalls) {
          for (const toolCall of msg.toolCalls) {
            const content = toToolCallContent({
              llmContent: '',
              returnDisplay: toolCall.resultDisplay ?? '',
            });
            const toolCallContent: acp.ToolCallContent[] = content
              ? [content]
              : [];

            const tool = this.context.toolRegistry.getTool(toolCall.name);

            await this.sendUpdate({
              sessionUpdate: 'tool_call',
              toolCallId: toolCall.id,
              rawInput: toolCall.args,
              status:
                toolCall.status === CoreToolCallStatus.Success
                  ? 'completed'
                  : 'failed',
              title: toolCall.displayName || toolCall.name,
              content: toolCallContent,
              kind: tool ? toAcpToolKind(tool.kind) : 'other',
            });
          }
        }
      }
    }
  }

  private isReadOnlyAgent(call: {
    name?: string;
    args?: Record<string, unknown>;
  }): boolean {
    if (
      call.name !== AGENT_TOOL_NAME ||
      typeof call.args?.['agent_name'] !== 'string'
    )
      return false;
    const definition = this.context.config
      .getAgentRegistry()
      .getDefinition(call.args['agent_name']);
    if (
      !definition ||
      definition.kind !== 'local' ||
      definition.mcpServers ||
      !definition.toolConfig?.tools.length
    )
      return false;
    return definition.toolConfig.tools.every((reference) => {
      const tool =
        typeof reference === 'string'
          ? this.context.toolRegistry.getTool(reference)
          : reference;
      return (
        tool &&
        'kind' in tool &&
        typeof tool.kind === 'string' &&
        ['read', 'search', 'fetch', 'think'].includes(tool.kind)
      );
    });
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const context = params._meta?.['gxde-ai-core/context_injector'];
    // Explicitly clear an inherited caller scope when this request omits context.
    const parsed =
      context === undefined
        ? { success: true as const, data: { text: '' } }
        : z.object({ text: z.string() }).safeParse(context);
    if (!parsed.success)
      throw new acp.RequestError(
        -32602,
        'Invalid context_injector payload: expected { text: string }',
      );
    return context_injector(parsed.data.text, () =>
      this.promptWithHistory(params),
    );
  }

  private async promptWithHistory(
    params: acp.PromptRequest,
  ): Promise<acp.PromptResponse> {
    const meta = params._meta?.['gxde-ai-core/history'];
    if (meta === undefined) return this.promptInternal(params);
    const parsed = z
      .object({
        conversationId: z.string().min(1),
        messageIndex: z.number().int().nonnegative(),
      })
      .safeParse(meta);
    if (!parsed.success)
      throw new acp.RequestError(
        -32602,
        'Invalid conversation history metadata',
      );
    const { conversationId, messageIndex } = parsed.data;
    const journal = await WorkspaceRewind.open(
      this.context.config.getTargetDir(),
    );
    return journal.runTurn(
      async () => {
        const mine = { journal, id: conversationId, turn: messageIndex };
        this.rewindTurn = mine;
        try {
          return await this.promptInternal(params);
        } finally {
          // The next turn may already have started while this one wound down.
          if (this.rewindTurn === mine) this.rewindTurn = undefined;
        }
      },
      conversationId,
      messageIndex,
    );
  }

  private async promptInternal(
    params: acp.PromptRequest,
  ): Promise<acp.PromptResponse> {
    this.pendingPrompt?.abort();
    const pendingSend = new AbortController();
    const replaced = this.runningController;
    this.pendingPrompt = this.runningController = pendingSend;

    // The turn just cancelled still has to record where it stopped.
    const previous = this.runningPrompt;
    let finished = () => {};
    this.runningPrompt = new Promise<void>((resolve) => (finished = resolve));
    try {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        previous,
        new Promise((resolve) => {
          timer = setTimeout(resolve, CANCEL_SETTLE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (replaced) this.superseded.add(replaced);
      return await this.promptSettled(params, pendingSend);
    } finally {
      finished();
    }
  }

  private async promptSettled(
    params: acp.PromptRequest,
    pendingSend: AbortController,
  ): Promise<acp.PromptResponse> {
    await this.context.config.waitForMcpInit();
    const revision = skillsRevision();
    if (revision !== this.loadedSkillsRevision) {
      await this.context.config.reloadSkills();
      this.loadedSkillsRevision = revision;
    }

    const context = this.context.config.getOnDemandSkills?.()
      ? skillDiscoveryContext(
          this.context.config.getSkillManager().getSkills(),
          !this.skillsAnnounced,
        )
      : '';
    return context_injector(
      [getInjectedTurnContext(), context].filter(Boolean).join('\n\n'),
      () => this.promptPrepared(params, pendingSend),
    );
  }

  private async promptPrepared(
    params: acp.PromptRequest,
    pendingSend: AbortController,
  ): Promise<acp.PromptResponse> {
    const retry = params._meta?.['gxde-ai-core/retry'] === true;
    if (!retry) this.deniedExternalReads.clear();
    const interrupted = this.failedRequest;
    const checkpoint =
      retry && !interrupted?.cancelled ? interrupted : undefined;
    if (retry && !checkpoint) {
      throw new acp.RequestError(
        -32602,
        'No interrupted model request to retry.',
      );
    }
    if (checkpoint) this.chat.setHistory(structuredClone(checkpoint.history));
    const promptId =
      checkpoint?.promptId ?? Math.random().toString(16).slice(2);
    const parts = checkpoint
      ? structuredClone(checkpoint.parts)
      : await this.#resolvePrompt(params.prompt, pendingSend.signal);

    // Command interception
    let commandText = '';

    for (const part of parts) {
      if (typeof part === 'object' && part !== null) {
        if (isTextPart(part)) {
          // It is a text part
          const text = part.text;
          commandText += text;
        } else {
          // Non-text part (image, embedded resource)
          // Stop looking for command
          break;
        }
      }
    }

    commandText = commandText.trim();

    if (
      commandText &&
      (commandText.startsWith('/') || commandText.startsWith('$'))
    ) {
      // If we found a command, pass it to handleCommand
      // Note: handleCommand currently expects `commandText` to be the command string
      // It uses `parts` argument but effectively ignores it in current implementation
      const handled = await this.handleCommand(commandText, parts);
      if (handled) {
        return {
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
        };
      }
    }

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let totalThoughtTokens = 0;
    const modelUsageMap = new Map<string, { input: number; output: number }>();

    const buildPromptResponse = (
      stopReason: acp.StopReason,
    ): acp.PromptResponse => ({
      stopReason,
      usage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cachedReadTokens: totalCachedTokens || undefined,
        thoughtTokens: totalThoughtTokens || undefined,
        totalTokens: totalInputTokens + totalOutputTokens,
      },
      _meta: {
        quota: {
          token_count: {
            input_tokens: totalInputTokens,
            output_tokens: totalOutputTokens,
          },
          model_usage: Array.from(modelUsageMap.entries()).map(
            ([modelName, counts]) => ({
              model: modelName,
              token_count: {
                input_tokens: counts.input,
                output_tokens: counts.output,
              },
            }),
          ),
        },
      },
    });

    let currentParts: Part[] =
      !checkpoint && this.currentModeId === CHAT_MODE_ID
        ? [...getChatEnvironmentContext(this.context.config), ...parts]
        : parts;
    if (!checkpoint && interrupted && !interrupted.rejected) {
      // Pick the interrupted task up where it stopped: completed tool rounds
      // stay in the history and unsent parts travel with the new message.
      this.chat.setHistory(structuredClone(interrupted.history));
      currentParts = [
        ...structuredClone(interrupted.parts),
        { text: INTERRUPTED_NOTE },
        ...currentParts,
      ];
    }
    this.failedRequest = undefined;
    const cancelled = (
      history: ReturnType<GeminiChat['getHistoryTurns']>,
      unsent: Part[],
    ): acp.PromptResponse => {
      // A turn that outlived the settle time must not touch its successor.
      if (!this.superseded.has(pendingSend)) {
        this.failedRequest = {
          history: structuredClone(history),
          parts: structuredClone(unsent),
          promptId,
          cancelled: true,
        };
      }
      return { stopReason: 'cancelled' };
    };
    let truncatedResponses = 0;
    let turnCount = 0;
    const maxTurns = this.context.config.getMaxSessionTurns();

    while (true) {
      turnCount++;
      if (maxTurns >= 0 && turnCount > maxTurns) {
        return buildPromptResponse('max_turn_requests');
      }

      if (pendingSend.signal.aborted) {
        return cancelled(this.chat.getHistoryTurns(), currentParts);
      }

      const toolCallRequests: ToolCallRequestInfo[] = [];
      let truncated = false;
      let stopReason: acp.StopReason = 'end_turn';
      const requestStartedAt = new Date();
      const requestAccount =
        this.context.config.getContentGeneratorConfig()?.providerAccount;
      let turnModelId = this.context.config.getModel();
      let turnInputTokens = 0;
      let turnOutputTokens = 0;
      let turnCachedTokens = 0;
      let turnThoughtTokens = 0;
      const streamId = randomUUID();
      const streamState = async (phase: 'start' | 'retry') =>
        this.sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { 'gxde-ai-core/stream': { id: streamId, phase } },
        });
      await streamState('start');
      const requestCheckpoint = {
        parts: structuredClone(currentParts),
        history: structuredClone(this.chat.getHistoryTurns()),
        promptId,
      };

      try {
        const responseStream = this.context.geminiClient.sendMessageStream(
          currentParts,
          pendingSend.signal,
          promptId,
        );

        for await (const event of responseStream) {
          if (pendingSend.signal.aborted) {
            return cancelled(
              requestCheckpoint.history,
              requestCheckpoint.parts,
            );
          }

          switch (event.type) {
            case GeminiEventType.Retry:
              toolCallRequests.length = 0;
              truncated = false;
              turnInputTokens =
                turnOutputTokens =
                turnCachedTokens =
                turnThoughtTokens =
                  0;
              await streamState('retry');
              break;
            case GeminiEventType.Content: {
              const content: acp.ContentBlock = {
                type: 'text',
                text: event.value,
              };

              await this.sendUpdate({
                sessionUpdate: 'agent_message_chunk',
                content,
              });
              break;
            }

            case GeminiEventType.Thought: {
              const thoughtText = thoughtChunk(event.value);
              await this.sendUpdate({
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: thoughtText },
              });
              break;
            }

            case GeminiEventType.ToolCallRequest:
              toolCallRequests.push(event.value);
              break;

            case GeminiEventType.Finished: {
              truncated = event.value.reason === FinishReason.MAX_TOKENS;
              const usage = event.value.usageMetadata;
              if (usage) {
                const billingRequest = await this.billing.recordAsync(
                  randomUUID(),
                  turnModelId,
                  usage,
                  requestAccount,
                  requestStartedAt,
                );
                const billing = {
                  request: billingRequest,
                  ...this.billing.snapshot(),
                };
                turnInputTokens = usage.promptTokenCount ?? turnInputTokens;
                turnOutputTokens =
                  usage.candidatesTokenCount ?? turnOutputTokens;
                turnCachedTokens =
                  usage.cachedContentTokenCount ?? turnCachedTokens;
                turnThoughtTokens =
                  usage.thoughtsTokenCount ?? turnThoughtTokens;

                await this.sendUpdate({
                  sessionUpdate: 'usage_update',
                  _meta: {
                    ...(usage.requestCost
                      ? { 'gxde-ai-core/requestCost': usage.requestCost }
                      : {}),
                    'gxde-ai-core/billing': billing,
                  },
                  used: turnInputTokens + turnOutputTokens,
                  size: tokenLimit(
                    turnModelId || this.context.config.getModel(),
                    this.context.config.getContentGeneratorConfig()
                      ?.providerAccount,
                  ),
                });
              }
              break;
            }

            case GeminiEventType.ModelInfo:
              turnModelId = event.value;
              break;

            case GeminiEventType.MaxSessionTurns:
              stopReason = 'max_turn_requests';
              break;

            case GeminiEventType.LoopDetected:
              stopReason = 'max_turn_requests';
              break;

            case GeminiEventType.ContextWindowWillOverflow:
              stopReason = 'max_tokens';
              break;

            case GeminiEventType.Error: {
              const parseResult = StructuredErrorSchema.safeParse(
                event.value.error,
              );
              const errData = parseResult.success ? parseResult.data : {};

              throw new acp.RequestError(
                errData.status ?? 500,
                errData.message ?? 'Unknown stream execution error.',
              );
            }

            default:
              break;
          }
        }
        if (!pendingSend.signal.aborted) this.skillsAnnounced = true;
      } catch (error) {
        if (
          !pendingSend.signal.aborted &&
          !(error instanceof Error && error.name === 'AbortError')
        ) {
          this.failedRequest = {
            ...requestCheckpoint,
            rejected: isRejectedRequest(error),
          };
        }
        if (getErrorStatus(error) === 429) {
          throw new acp.RequestError(
            429,
            'Rate limit exceeded. Try again later.',
          );
        }

        if (
          pendingSend.signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          return cancelled(requestCheckpoint.history, requestCheckpoint.parts);
        }

        if (error instanceof acp.RequestError) {
          throw error;
        }

        if (
          error instanceof InvalidStreamError ||
          (error &&
            typeof error === 'object' &&
            'type' in error &&
            (error.type === 'NO_RESPONSE_TEXT' ||
              error.type === 'NO_FINISH_REASON' ||
              error.type === 'MALFORMED_FUNCTION_CALL' ||
              error.type === 'UNEXPECTED_TOOL_CALL' ||
              error.type === 'MAX_TOKENS_EXCEEDED' ||
              error.type === 'SAFETY_BLOCKED' ||
              error.type === 'RECITATION_BLOCKED' ||
              error.type === 'OTHER_BLOCKED' ||
              error.type === 'THINKING_ONLY_RESPONSE'))
        ) {
          // The stream ended with an empty response or malformed tool call.
          // Treat this as a graceful end to the model's turn rather than a crash.
          this.failedRequest = undefined;
          return buildPromptResponse(
            'type' in error && error.type === 'MAX_TOKENS_EXCEEDED'
              ? 'max_tokens'
              : 'end_turn',
          );
        }

        throw new acp.RequestError(
          getErrorStatus(error) || 500,
          getAcpErrorMessage(error),
        );
      }

      totalInputTokens += turnInputTokens;
      totalOutputTokens += turnOutputTokens;
      totalCachedTokens += turnCachedTokens;
      totalThoughtTokens += turnThoughtTokens;

      if (turnInputTokens > 0 || turnOutputTokens > 0) {
        const existing = modelUsageMap.get(turnModelId) ?? {
          input: 0,
          output: 0,
        };
        existing.input += turnInputTokens;
        existing.output += turnOutputTokens;
        modelUsageMap.set(turnModelId, existing);
      }

      if (stopReason !== 'end_turn') {
        return buildPromptResponse(stopReason);
      }

      truncatedResponses = truncated ? truncatedResponses + 1 : 0;
      if (toolCallRequests.length === 0) {
        if (!truncated) break;
        if (truncatedResponses > MAX_TRUNCATED_CONTINUATIONS) {
          return buildPromptResponse('max_tokens');
        }
        currentParts = [{ text: TRUNCATED_NOTE }];
        continue;
      }

      const toolResponseParts: Part[] = [];
      for (let at = 0; at < toolCallRequests.length; ) {
        const first = toolCallRequests[at++];
        const batch = [first];
        // Bound independent read-only delegates; keep mutating and mixed work ordered.
        if (this.isReadOnlyAgent(first)) {
          while (
            at < toolCallRequests.length &&
            batch.length < 2 &&
            this.isReadOnlyAgent(toolCallRequests[at])
          )
            batch.push(toolCallRequests[at++]);
        }
        const responses = await Promise.all(
          batch.map((request) =>
            this.runTool(pendingSend.signal, promptId, {
              id: request.callId,
              name: request.name,
              args: request.args,
            }),
          ),
        );
        toolResponseParts.push(...responses.flat());
      }

      currentParts = truncated
        ? [...toolResponseParts, { text: TRUNCATED_NOTE }]
        : toolResponseParts;
    }

    return buildPromptResponse('end_turn');
  }

  private async handleCommand(
    commandText: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    parts: Part[],
  ): Promise<boolean> {
    const gitService = await this.context.config.getGitService();
    const commandContext = {
      agentContext: this.context,
      settings: this.settings,
      git: gitService,
      sendMessage: async (text: string) => {
        await this.sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      },
    };

    return this.commandHandler.handleCommand(commandText, commandContext);
  }

  private async sendUpdate(update: acp.SessionUpdate): Promise<void> {
    const params: acp.SessionNotification = {
      sessionId: this.id,
      update,
    };

    await this.connection.sessionUpdate(params);
  }

  private async runTool(
    abortSignal: AbortSignal,
    promptId: string,
    fc: FunctionCall,
  ): Promise<Part[]> {
    const callId = fc.id ?? this.generateCallId(fc.name || 'unknown');
    const args = fc.args ?? {};

    const startTime = Date.now();

    let completedResult: ToolResult | undefined;
    const errorResponse = (error: Error) => {
      const durationMs = Date.now() - startTime;
      logToolCall(
        this.context.config,
        new ToolCallEvent(
          undefined,
          fc.name ?? '',
          args,
          durationMs,
          false,
          promptId,
          typeof tool !== 'undefined' && tool instanceof DiscoveredMCPTool
            ? 'mcp'
            : 'native',
          error.message,
        ),
      );

      return [
        {
          functionResponse: {
            id: callId,
            name: fc.name ?? '',
            response: {
              error: error.message,
              ...(completedResult
                ? { output: partListUnionToString(completedResult.llmContent) }
                : {}),
            },
          },
        },
      ];
    };

    if (!fc.name) {
      return errorResponse(new Error('Missing function name'));
    }

    const toolRegistry = this.context.toolRegistry;
    const tool = toolRegistry.getTool(fc.name);

    if (!tool) {
      return errorResponse(
        new Error(`Tool "${fc.name}" not found in registry.`),
      );
    }

    try {
      if (!(tool instanceof DiscoveredMCPTool)) {
        await authorizeExternalRead(
          fc.name,
          args,
          this.context.config,
          this.connection,
          this.id,
          callId,
          abortSignal,
          this.deniedExternalReads,
        );
      }
      const invocation = tool.build(args);

      const displayTitle =
        typeof invocation.getDisplayTitle === 'function'
          ? invocation.getDisplayTitle()
          : invocation.getDescription();

      const explanation =
        typeof invocation.getExplanation === 'function'
          ? invocation.getExplanation()
          : '';

      const confirmationDetails =
        await invocation.shouldConfirmExecute(abortSignal);

      if (confirmationDetails) {
        const content: acp.ToolCallContent[] = [];

        const isAskUser = confirmationDetails.type === 'ask_user';
        const askUserQuestions = isAskUser
          ? confirmationDetails.questions
          : undefined;

        if (confirmationDetails.type === 'edit') {
          content.push({
            type: 'diff',
            path: confirmationDetails.filePath,
            oldText: confirmationDetails.originalContent,
            newText: confirmationDetails.newContent,
            _meta: {
              kind: !confirmationDetails.originalContent
                ? 'add'
                : confirmationDetails.newContent === ''
                  ? 'delete'
                  : 'modify',
            },
          });
        }

        if (askUserQuestions) {
          content.push({
            type: 'content',
            content: {
              type: 'text',
              text: formatAskUserQuestions(askUserQuestions),
            },
          });
        }

        if (explanation) {
          content.push({
            type: 'content',
            content: { type: 'text', text: explanation },
          });
        }

        await this.sendUpdate({
          sessionUpdate: 'tool_call',
          rawInput: args,
          toolCallId: callId,
          status: 'pending',
          title: displayTitle,
          content,
          locations: invocation.toolLocations(),
          kind: toAcpToolKind(tool.kind),
        });

        const params: acp.RequestPermissionRequest = {
          sessionId: this.id,
          options: askUserQuestions
            ? toAskUserPermissionOptions(askUserQuestions)
            : toPermissionOptions(
                confirmationDetails,
                this.context.config,
                this.settings.merged.security.enablePermanentToolApproval,
              ),
          ...(askUserQuestions
            ? { _meta: toAskUserMeta(askUserQuestions) }
            : {}),
          toolCall: {
            toolCallId: callId,
            status: 'pending',
            title: displayTitle,
            content,
            locations: invocation.toolLocations(),
            kind: toAcpToolKind(tool.kind),
          },
        };

        const output = RequestPermissionResponseSchema.parse(
          await this.connection.requestPermission(params),
        );

        const askUserResponse = askUserQuestions
          ? parseAskUserResponse(output, askUserQuestions)
          : undefined;

        const outcome = askUserResponse
          ? askUserResponse.outcome
          : output.outcome.outcome === 'cancelled'
            ? ToolConfirmationOutcome.Cancel
            : z
                .nativeEnum(ToolConfirmationOutcome)
                .parse(output.outcome.optionId);

        if (askUserResponse) {
          await confirmationDetails.onConfirm(outcome, {
            answers: askUserResponse.answers,
          });
        } else {
          await confirmationDetails.onConfirm(outcome);

          // Update policy to enable Always Allow persistence
          await updatePolicy(
            tool,
            outcome,
            confirmationDetails,
            this.context,
            this.context.messageBus,
            invocation,
          );
        }

        switch (outcome) {
          case ToolConfirmationOutcome.Cancel: {
            const cancelError = new Error(
              `Tool "${fc.name}" was canceled by the user.`,
            );
            await this.sendUpdate({
              sessionUpdate: 'tool_call_update',
              toolCallId: callId,
              status: 'failed',
              content: [
                {
                  type: 'content',
                  content: { type: 'text', text: cancelError.message },
                },
              ],
              kind: toAcpToolKind(tool.kind),
            });
            return errorResponse(cancelError);
          }
          case ToolConfirmationOutcome.ProceedOnce:
          case ToolConfirmationOutcome.ProceedAlways:
          case ToolConfirmationOutcome.ProceedAlwaysAndSave:
          case ToolConfirmationOutcome.ProceedAlwaysServer:
          case ToolConfirmationOutcome.ProceedAlwaysTool:
          case ToolConfirmationOutcome.ModifyWithEditor:
            break;
          default: {
            const resultOutcome: never = outcome;
            throw new Error(`Unexpected: ${resultOutcome}`);
          }
        }
      } else {
        const content: acp.ToolCallContent[] = [];

        if (explanation) {
          content.push({
            type: 'content',
            content: { type: 'text', text: explanation },
          });
        }

        await this.sendUpdate({
          sessionUpdate: 'tool_call',
          rawInput: args,
          toolCallId: callId,
          status: 'in_progress',
          title: displayTitle,
          content,
          locations: invocation.toolLocations(),
          kind: toAcpToolKind(tool.kind),
        });
      }

      // Serialize delivery so the final tool update cannot overtake live child progress.
      let progressUpdates = Promise.resolve();
      const execute = async () => {
        try {
          return await invocation.execute({
            abortSignal,
            updateOutput: (output) => {
              if (!isSubagentProgress(output)) return;
              const content = toToolCallContent({
                llmContent: '',
                returnDisplay: output,
              });
              if (!content) return;
              progressUpdates = progressUpdates
                .then(() =>
                  this.sendUpdate({
                    sessionUpdate: 'tool_call_update',
                    toolCallId: callId,
                    status:
                      output.state === 'error' || output.state === 'cancelled'
                        ? 'failed'
                        : output.state === 'completed'
                          ? 'completed'
                          : 'in_progress',
                    content: [content],
                  }),
                )
                .catch((error) =>
                  debugLogger.warn(
                    'Subagent progress update failed',
                    getAcpErrorMessage(error),
                  ),
                );
            },
          });
        } finally {
          await progressUpdates;
        }
      };
      const kind = toAcpToolKind(tool.kind);
      const toolResult: ToolResult =
        this.rewindTurn && fc.name === AGENT_TOOL_NAME
          ? await this.rewindTurn.journal.withTools(
              this.rewindTurn.id,
              this.rewindTurn.turn,
              execute,
            )
          : this.rewindTurn &&
              fc.name !== WRITE_TODOS_TOOL_NAME &&
              ['edit', 'delete', 'move', 'execute', 'other'].includes(kind)
            ? await this.rewindTurn.journal.record(
                this.rewindTurn.id,
                this.rewindTurn.turn,
                execute,
              )
            : await execute();
      completedResult = toolResult;
      if (!toolResult.error) {
        const tasks = z
          .object({
            todos: z.array(
              z.object({
                description: z.string().min(1),
                status: z.enum([
                  'pending',
                  'in_progress',
                  'completed',
                  'blocked',
                  'cancelled',
                ]),
              }),
            ),
          })
          .safeParse(toolResult.returnDisplay);
        if (tasks.success)
          await this.sendUpdate({
            sessionUpdate: 'plan',
            entries: tasks.data.todos.map((task) => ({
              content: task.description,
              priority: 'medium',
              status:
                task.status === 'blocked'
                  ? 'pending'
                  : task.status === 'cancelled'
                    ? 'completed'
                    : task.status,
              _meta: { 'gxde-ai-core/taskStatus': task.status },
            })),
          });
      }

      if (
        fc.name === 'run_shell_command' &&
        !toolResult.error &&
        toolResult.data?.['isError'] === true
      ) {
        throw new Error(
          `Command exited with code: ${String(toolResult.data['exitCode'] ?? 'unknown')}`,
        );
      }
      const content = toToolCallContent(toolResult);

      const updateContent: acp.ToolCallContent[] = content ? [content] : [];

      await this.sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status:
          isSubagentProgress(toolResult.returnDisplay) &&
          ['error', 'cancelled'].includes(toolResult.returnDisplay.state ?? '')
            ? 'failed'
            : 'completed',
        title: displayTitle,
        content: updateContent,
        locations: invocation.toolLocations(),
        kind: toAcpToolKind(tool.kind),
      });

      const durationMs = Date.now() - startTime;
      logToolCall(
        this.context.config,
        new ToolCallEvent(
          undefined,
          fc.name ?? '',
          args,
          durationMs,
          true,
          promptId,
          typeof tool !== 'undefined' && tool instanceof DiscoveredMCPTool
            ? 'mcp'
            : 'native',
        ),
      );

      this.chat.recordCompletedToolCalls(this.context.config.getActiveModel(), [
        {
          status: CoreToolCallStatus.Success,
          request: {
            callId,
            name: fc.name,
            args,
            isClientInitiated: false,
            prompt_id: promptId,
          },
          tool,
          invocation,
          response: {
            callId,
            responseParts: convertToFunctionResponse(
              fc.name,
              callId,
              toolResult.llmContent,
              this.context.config.getActiveModel(),
              this.context.config,
            ),
            resultDisplay: toolResult.returnDisplay,
            error: undefined,
            errorType: undefined,
          },
        },
      ]);

      return convertToFunctionResponse(
        fc.name,
        callId,
        toolResult.llmContent,
        this.context.config.getActiveModel(),
        this.context.config,
      );
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));

      const priorOutput = completedResult
        ? toToolCallContent({ ...completedResult, error: undefined })
        : null;
      await this.sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'failed',
        content: [
          ...(priorOutput ? [priorOutput] : []),
          { type: 'content', content: { type: 'text', text: error.message } },
        ],
        kind: toAcpToolKind(tool.kind),
      });

      const responseParts = errorResponse(error);
      this.chat.recordCompletedToolCalls(this.context.config.getActiveModel(), [
        {
          status: CoreToolCallStatus.Error,
          request: {
            callId,
            name: fc.name,
            args,
            isClientInitiated: false,
            prompt_id: promptId,
          },
          tool,
          response: {
            callId,
            responseParts,
            resultDisplay: completedResult?.returnDisplay ?? error.message,
            error,
            errorType: undefined,
          },
        },
      ]);

      return responseParts;
    }
  }

  async #resolvePrompt(
    message: acp.ContentBlock[],
    abortSignal: AbortSignal,
  ): Promise<Part[]> {
    const FILE_URI_SCHEME = 'file://';

    const embeddedContext: acp.EmbeddedResourceResource[] = [];

    const parts = message.map((part) => {
      switch (part.type) {
        case 'text':
          return { text: part.text };
        case 'image':
        case 'audio':
          return {
            inlineData: {
              mimeType: part.mimeType,
              data: part.data,
            },
          };
        case 'resource_link': {
          if (part.uri.startsWith(FILE_URI_SCHEME)) {
            return {
              fileData: {
                mimeData: part.mimeType,
                name: part.name,
                fileUri: part.uri.slice(FILE_URI_SCHEME.length),
              },
            };
          } else {
            return { text: `@${part.uri}` };
          }
        }
        case 'resource': {
          embeddedContext.push(part.resource);
          return { text: `@${part.resource.uri}` };
        }
        default: {
          const unreachable: never = part;
          throw new Error(`Unexpected chunk type: '${unreachable}'`);
        }
      }
    });

    const atPathCommandParts = parts.filter((part) => 'fileData' in part);

    if (atPathCommandParts.length === 0 && embeddedContext.length === 0) {
      return parts;
    }

    const atPathToResolvedSpecMap = new Map<string, string>();

    // Get centralized file discovery service
    const fileDiscovery = this.context.config.getFileService();
    const fileFilteringOptions: FilterFilesOptions =
      this.context.config.getFileFilteringOptions();

    const pathSpecsToRead: string[] = [];
    const contentLabelsForDisplay: string[] = [];
    const ignoredPaths: string[] = [];
    const directContents: Array<{
      spec: string;
      content?: string;
      part?: Part;
    }> = [];

    const toolRegistry = this.context.toolRegistry;
    const readManyFilesTool = new ReadManyFilesTool(
      this.context.config,
      this.context.messageBus,
    );
    const globTool = toolRegistry.getTool('glob');

    if (!readManyFilesTool) {
      throw new Error('Error: read_many_files tool not found.');
    }

    for (const atPathPart of atPathCommandParts) {
      const pathName = atPathPart.fileData!.fileUri;
      // Check if path should be ignored
      if (fileDiscovery.shouldIgnoreFile(pathName, fileFilteringOptions)) {
        ignoredPaths.push(pathName);
        debugLogger.warn(`Path ${pathName} is ignored and will be skipped.`);
        continue;
      }
      let currentPathSpec = pathName;
      let resolvedSuccessfully = false;
      let readDirectly = false;
      let isDirectory = false;

      const result = await resolveAtCommandPath(
        pathName,
        this.context.config,
        (msg) => this.debug(msg),
      );

      let validationError: string | null = null;
      let absolutePath: string;
      let resolved: ResolvedAtCommandPath | undefined;

      if (result.status === 'resolved') {
        resolved = result.resolved;
        absolutePath = resolved.absolutePath;
      } else if (result.status === 'unauthorized') {
        absolutePath = result.absolutePath;
        validationError = result.error;
      } else if (result.status === 'invalid') {
        // Already logged in resolveAtCommandPath
        continue;
      } else {
        // Result is not_found.
        // We still check if it's an unauthorized absolute path that we can ask permission for,
        // specifically for paths that are completely outside the root and not even in any workspace directory.
        // For relative paths not found anywhere, we resolve relative to targetDir for permission check.
        absolutePath = path.resolve(
          this.context.config.getTargetDir(),
          pathName,
        );
      }

      if (
        !resolved &&
        validationError &&
        !isWithinRoot(absolutePath, this.context.config.getTargetDir())
      ) {
        try {
          const stats = await fs.stat(absolutePath);
          if (stats.isDirectory() || stats.isFile()) {
            await authorizeExternalRead(
              stats.isDirectory() ? LS_TOOL_NAME : READ_FILE_TOOL_NAME,
              stats.isDirectory()
                ? { dir_path: absolutePath }
                : { file_path: absolutePath },
              this.context.config,
              this.connection,
              this.id,
              `resolve-prompt-${randomUUID()}`,
              abortSignal,
              this.deniedExternalReads,
            );
            validationError = this.context.config.validatePathAccess(
              absolutePath,
              'read',
            );
          }
        } catch (error) {
          this.debug(
            `Failed to request permission for absolute attachment ${pathName}: ${getErrorMessage(error)}`,
          );
          await this.sendUpdate({
            sessionUpdate: 'agent_thought_chunk',
            content: {
              type: 'text',
              text: `Warning: Failed to display permission dialog for \`${absolutePath}\`. Error: ${getErrorMessage(error)}`,
            },
          });
        }
      }

      try {
        if (!validationError) {
          // If it's an absolute path that is authorized (e.g. added via readOnlyPaths),
          // read it directly to avoid ReadManyFilesTool absolute path resolution issues.
          if (
            (path.isAbsolute(pathName) ||
              !isWithinRoot(
                absolutePath,
                this.context.config.getTargetDir(),
              )) &&
            !readDirectly
          ) {
            try {
              const stats = resolved
                ? resolved.stats
                : await fs.stat(absolutePath);
              if (stats.isFile()) {
                const fileReadResult = await processSingleFileContent(
                  absolutePath,
                  this.context.config.getTargetDir(),
                  this.context.config.getFileSystemService(),
                );

                if (!fileReadResult.error) {
                  if (
                    typeof fileReadResult.llmContent === 'object' &&
                    'inlineData' in fileReadResult.llmContent
                  ) {
                    directContents.push({
                      spec: pathName,
                      part: fileReadResult.llmContent,
                    });
                  } else if (typeof fileReadResult.llmContent === 'string') {
                    let contentToPush = fileReadResult.llmContent;
                    if (fileReadResult.isTruncated) {
                      contentToPush = `[WARNING: This file was truncated]\n\n${contentToPush}`;
                    }
                    directContents.push({
                      spec: pathName,
                      content: contentToPush,
                    });
                  }
                  readDirectly = true;
                  resolvedSuccessfully = true;
                } else {
                  this.debug(
                    `Direct read failed for absolute path ${pathName}: ${fileReadResult.error}`,
                  );
                  await this.sendUpdate({
                    sessionUpdate: 'agent_thought_chunk',
                    content: {
                      type: 'text',
                      text: `Warning: file read failed for \`${pathName}\`. Reason: ${fileReadResult.error}`,
                    },
                  });
                  continue;
                }
              }
            } catch (error) {
              this.debug(
                `File stat/access error for absolute path ${pathName}: ${getErrorMessage(error)}`,
              );
              await this.sendUpdate({
                sessionUpdate: 'agent_thought_chunk',
                content: {
                  type: 'text',
                  text: `Warning: file access failed for \`${pathName}\`. Reason: ${getErrorMessage(error)}`,
                },
              });
              continue;
            }
          }

          if (!readDirectly) {
            const stats = resolved
              ? resolved.stats
              : await fs.stat(absolutePath);
            isDirectory = stats.isDirectory();
            this.debug(
              `Path ${pathName} resolved to ${isDirectory ? 'directory' : 'file'}: ${currentPathSpec}`,
            );
            resolvedSuccessfully = true;
          }
        } else {
          this.debug(
            `Path ${pathName} access disallowed: ${validationError}. Skipping.`,
          );
          await this.sendUpdate({
            sessionUpdate: 'agent_thought_chunk',
            content: {
              type: 'text',
              text: `Warning: skipping access to \`${pathName}\`. Reason: ${validationError}`,
            },
          });
        }
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') {
          if (this.context.config.getEnableRecursiveFileSearch() && globTool) {
            this.debug(
              `Path ${pathName} not found directly, attempting glob search.`,
            );
            try {
              const globResult = await globTool.buildAndExecute(
                {
                  pattern: `**/*${pathName}*`,
                  path: this.context.config.getTargetDir(),
                },
                abortSignal,
              );
              if (
                globResult.llmContent &&
                typeof globResult.llmContent === 'string' &&
                !globResult.llmContent.startsWith('No files found') &&
                !globResult.llmContent.startsWith('Error:')
              ) {
                const lines = globResult.llmContent.split('\n');
                if (lines.length > 1 && lines[1]) {
                  const firstMatchAbsolute = lines[1].trim();
                  currentPathSpec = path.relative(
                    this.context.config.getTargetDir(),
                    firstMatchAbsolute,
                  );
                  this.debug(
                    `Glob search for ${pathName} found ${firstMatchAbsolute}, using relative path: ${currentPathSpec}`,
                  );
                  resolvedSuccessfully = true;
                } else {
                  this.debug(
                    `Glob search for '**/*${pathName}*' did not return a usable path. Path ${pathName} will be skipped.`,
                  );
                }
              } else {
                this.debug(
                  `Glob search for '**/*${pathName}*' found no files or an error. Path ${pathName} will be skipped.`,
                );
              }
            } catch (globError) {
              debugLogger.error(
                `Error during glob search for ${pathName}: ${getErrorMessage(globError)}`,
              );
            }
          } else {
            this.debug(
              `Glob tool not found. Path ${pathName} will be skipped.`,
            );
          }
        } else {
          debugLogger.error(
            `Error stating path ${pathName}. Path ${pathName} will be skipped.`,
          );
        }
      }
      if (resolvedSuccessfully) {
        if (!readDirectly && !isDirectory) {
          pathSpecsToRead.push(currentPathSpec);
          contentLabelsForDisplay.push(pathName);
        }
        atPathToResolvedSpecMap.set(pathName, currentPathSpec);
      }
    }

    // Construct the initial part of the query for the LLM
    let initialQueryText = '';
    for (let i = 0; i < parts.length; i++) {
      const chunk = parts[i];
      if ('text' in chunk) {
        initialQueryText += chunk.text;
      } else {
        // type === 'atPath'
        const resolvedSpec =
          chunk.fileData && atPathToResolvedSpecMap.get(chunk.fileData.fileUri);
        if (
          i > 0 &&
          initialQueryText.length > 0 &&
          !initialQueryText.endsWith(' ') &&
          resolvedSpec
        ) {
          // Add space if previous part was text and didn't end with space, or if previous was @path
          const prevPart = parts[i - 1];
          if (
            'text' in prevPart ||
            ('fileData' in prevPart &&
              atPathToResolvedSpecMap.has(prevPart.fileData!.fileUri))
          ) {
            initialQueryText += ' ';
          }
        }
        if (resolvedSpec) {
          initialQueryText += `@${resolvedSpec}`;
        } else {
          // If not resolved for reading (e.g. lone @ or invalid path that was skipped),
          // add the original @-string back, ensuring spacing if it's not the first element.
          if (
            i > 0 &&
            initialQueryText.length > 0 &&
            !initialQueryText.endsWith(' ') &&
            !chunk.fileData?.fileUri.startsWith(' ')
          ) {
            initialQueryText += ' ';
          }
          if (chunk.fileData?.fileUri) {
            initialQueryText += `@${chunk.fileData.fileUri}`;
          }
        }
      }
    }
    initialQueryText = initialQueryText.trim();
    // Inform user about ignored paths
    if (ignoredPaths.length > 0) {
      this.debug(
        `Ignored ${ignoredPaths.length} files: ${ignoredPaths.join(', ')}`,
      );
    }

    const processedQueryParts: Part[] = [{ text: initialQueryText }];

    if (
      pathSpecsToRead.length === 0 &&
      embeddedContext.length === 0 &&
      directContents.length === 0
    ) {
      if (atPathToResolvedSpecMap.size === 0) {
        // Fallback for lone "@" or completely invalid @-commands resulting in empty initialQueryText
        debugLogger.warn('No valid file paths found in @ commands to read.');
      }
      return [{ text: initialQueryText }];
    }

    if (pathSpecsToRead.length > 0) {
      const toolArgs = {
        include: pathSpecsToRead,
      };

      const callId = this.generateCallId(readManyFilesTool.name);

      try {
        const invocation = readManyFilesTool.build(toolArgs);

        const displayTitle =
          typeof invocation.getDisplayTitle === 'function'
            ? invocation.getDisplayTitle()
            : invocation.getDescription();

        await this.sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          status: 'in_progress',
          title: displayTitle,
          content: [],
          locations: invocation.toolLocations(),
          kind: toAcpToolKind(readManyFilesTool.kind),
        });

        const result = await invocation.execute({ abortSignal });
        const content = toToolCallContent(result) || {
          type: 'content',
          content: {
            type: 'text',
            text: `Successfully read: ${contentLabelsForDisplay.join(', ')}`,
          },
        };
        await this.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: 'completed',
          title: displayTitle,
          content: content ? [content] : [],
          locations: invocation.toolLocations(),
          kind: toAcpToolKind(readManyFilesTool.kind),
        });
        if (Array.isArray(result.llmContent)) {
          const fileContentRegex = /^--- (.*?) ---\n\n([\s\S]*?)\n\n$/;
          processedQueryParts.push({
            text: `\n${REFERENCE_CONTENT_START}`,
          });
          for (const part of result.llmContent) {
            if (typeof part === 'string') {
              const match = fileContentRegex.exec(part);
              if (match) {
                const filePathSpecInContent = match[1]; // This is a resolved pathSpec
                const fileActualContent = match[2].trim();
                processedQueryParts.push({
                  text: `\nContent from @${filePathSpecInContent}:\n`,
                });
                processedQueryParts.push({ text: fileActualContent });
              } else {
                processedQueryParts.push({ text: part });
              }
            } else {
              // part is a Part object.
              processedQueryParts.push(part);
            }
          }
        } else {
          debugLogger.warn(
            'read_many_files tool returned no content or empty content.',
          );
        }
      } catch (error: unknown) {
        await this.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: 'failed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `Error reading files (${contentLabelsForDisplay.join(', ')}): ${getErrorMessage(error)}`,
              },
            },
          ],
          kind: toAcpToolKind(readManyFilesTool.kind),
        });

        throw error;
      }
    }

    if (directContents.length > 0) {
      const hasReferenceStart = processedQueryParts.some(
        (p) =>
          'text' in p &&
          typeof p.text === 'string' &&
          p.text.includes(REFERENCE_CONTENT_START),
      );
      if (!hasReferenceStart) {
        processedQueryParts.push({
          text: `\n${REFERENCE_CONTENT_START}`,
        });
      }
      for (const item of directContents) {
        processedQueryParts.push({
          text: `\nContent from @${item.spec}:\n`,
        });
        if (item.content) {
          processedQueryParts.push({ text: item.content });
        } else if (item.part) {
          processedQueryParts.push(item.part);
        }
      }
    }

    if (embeddedContext.length > 0) {
      processedQueryParts.push({
        text: '\n--- Content from referenced context ---',
      });

      for (const contextPart of embeddedContext) {
        processedQueryParts.push({
          text: `\nContent from @${contextPart.uri}:\n`,
        });
        if ('blob' in contextPart && typeof contextPart.blob === 'string') {
          // blob 优先：客户端可能同时带上兼容用的 text 字段，不能让图片被丢掉
          processedQueryParts.push({
            inlineData: {
              mimeType: contextPart.mimeType ?? 'image/png',
              data: contextPart.blob,
            },
          });
        } else if ('text' in contextPart) {
          processedQueryParts.push({
            text: contextPart.text,
          });
        }
      }
    }

    return processedQueryParts;
  }

  debug(msg: string) {
    if (this.context.config.getDebugMode()) {
      debugLogger.warn(msg);
    }
  }
}
