/**
 * @license
 * Copyright 2026 Google LLC
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { handleSkillsRequest } from './acpSkills.js';
import {
  type AgentLoopContext,
  WorkspaceRewind,
  AuthType,
  getActiveAccount,
  getVersion,
  isReasoningEffort,
  loadAccountKey,
  PROVIDER_PRESETS,
  type ProviderAccount,
  readAccounts,
  SEARCH_PROVIDERS,
  listSearchKeys,
  updateSearchKey,
  saveAccount,
  deleteAccount,
  selectAccount,
} from '@google/gemini-cli-core';
import * as acp from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { CliArgs } from '../config/config.js';
import { getAcpErrorMessage } from './acpErrors.js';
import { fetchProviderBilling } from './providerBilling.js';
import { providerBillingPolicy } from './providerBillingPolicy.js';
import { fetchProviderModelCatalog } from './providerModels.js';
import { AcpSessionManager, type AuthDetails } from './acpSessionManager.js';

// Make the A.C.P able to control the auth providers
// Now defining the communication schemas.
const providerModelSchema = z
  .object({
    id: z.string().trim().min(1),
    contextWindowSize: z.number().int().positive().optional(),
    enableThinking: z.boolean().optional(),
    thinkingMandatory: z.boolean().optional(),
    reasoning: z
      .object({
        profile: z.string().optional(),
        thinking: z.boolean().optional(),
        efforts: z.array(z.string()).optional(),
        defaultEffort: z.string().optional(),
        canDisable: z.boolean().optional(),
        toggleOnly: z.boolean().optional(),
        disableField: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

const providerAccountInputSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1),
  providerId: z.string().trim().min(1),
  protocol: z.enum(['openai', 'anthropic', 'gemini']),
  baseUrl: z.string().url(),
  models: z.array(providerModelSchema).min(1),
  model: z.string().trim().min(1),
});

const providerSaveParamsSchema = z.object({
  account: providerAccountInputSchema,
  apiKey: z.string().optional(),
});

const providerIdSchema = z.object({
  id: z.string().uuid(),
});

const providerModelsParamsSchema = z.object({
  accountId: z.string().uuid().optional(),
  /** 客户端正在添加新账号（尚未保存）时直接传入的表单值。 */
  baseUrl: z.string().url().optional(),
  protocol: z.enum(['openai', 'anthropic', 'gemini']).optional(),
  apiKey: z.string().trim().min(1).optional(),
});

const providerActivateParamsSchema = z.object({
  id: z.string().uuid(),
  model: z.string().trim().min(1).optional(),
});

const sessionSetProviderParamsSchema = z.object({
  sessionId: z.string().min(1),
  providerAccountId: z.string().uuid(),
  model: z.string().trim().min(1).optional(),
});

const sessionSetModelParamsSchema = z.object({
  sessionId: z.string().min(1),
  modelId: z.string().trim().min(1),
});

export class GeminiAgent {
  private sessionManager: AcpSessionManager;

  constructor(
    private context: AgentLoopContext,
    private settings: LoadedSettings,
    argv: CliArgs,
    connection: acp.AgentSideConnection,
  ) {
    this.sessionManager = new AcpSessionManager(settings, argv, connection);
  }

  async dispose(): Promise<void> {
    await this.sessionManager.dispose();
  }

  async initialize(
    args: acp.InitializeRequest,
  ): Promise<acp.InitializeResponse> {
    if (args.clientCapabilities) {
      this.sessionManager.setClientCapabilities(args.clientCapabilities);
    }

    const authMethods = [
      {
        id: AuthType.PROVIDER_ACCOUNT,
        name: 'Provider account',
        description:
          'Use a provider account configured with /auth or the gxde-ai-core/auth/providers extension methods',
      },
    ];

    await this.context.config.initialize();
    const version = await getVersion();
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      authMethods,
      agentInfo: {
        name: 'gxde-ai-core',
        title: 'GXDE AI Core',
        version,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: true,
          sse: true,
        },
        _meta: {
          'gxde-ai-core': {
            contextInjector: {
              metadataKey: 'gxde-ai-core/context_injector',
              scope: 'turn',
              persisted: false,
            },
            skills: {
              list: 'gxde-ai-core/skills/list',
              install: 'gxde-ai-core/skills/install',
              remove: 'gxde-ai-core/skills/remove',
              setEnabled: 'gxde-ai-core/skills/setEnabled',
            },
            searchKeys: {
              list: 'gxde-ai-core/search/keys/list',
              update: 'gxde-ai-core/search/keys/update',
            },
            providerAccounts: {
              methods: [
                'gxde-ai-core/auth/providers/list',
                'gxde-ai-core/auth/providers/current',
                'gxde-ai-core/auth/providers/billing',
                'gxde-ai-core/auth/providers/save',
                'gxde-ai-core/auth/providers/delete',
                'gxde-ai-core/auth/providers/activate',
                'gxde-ai-core/auth/providers/models',
              ],
            },
            sessions: {
              // A new prompt continues a failed or cancelled turn.
              resumesInterrupted: true,
              billing: 'gxde-ai-core/session/billing',
              rewind: 'gxde-ai-core/history/rewind',
              setProvider: 'gxde-ai-core/session/setProvider',
              setModel: 'gxde-ai-core/session/setModel',
              setReasoningEffort: 'gxde-ai-core/session/setReasoningEffort',
            },
          },
        },
      },
    };
  }

  async authenticate(req: acp.AuthenticateRequest): Promise<void> {
    if (req.methodId !== AuthType.PROVIDER_ACCOUNT) {
      throw new acp.RequestError(
        -32000,
        'Only provider-account authentication is supported. Manage accounts with the gxde-ai-core/auth/providers extension methods.',
      );
    }

    const account = getActiveAccount();
    if (!account) {
      throw new acp.RequestError(
        -32000,
        'No active provider account. Add and activate one with the gxde-ai-core/auth/providers extension methods.',
      );
    }

    const apiKey = await loadAccountKey(account.id);
    if (!apiKey) {
      throw new acp.RequestError(
        -32000,
        'The active provider account has no API key. Save or update it with gxde-ai-core/auth/providers/save.',
      );
    }

    this.settings.setValue(
      SettingScope.User,
      'security.auth.selectedType',
      AuthType.PROVIDER_ACCOUNT,
    );
    this.settings.refreshProviderAccount();

    try {
      await this.context.config.refreshAuth(AuthType.PROVIDER_ACCOUNT);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }
  }

  private getAuthDetails(): AuthDetails {
    return {};
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case 'gxde-ai-core/search/keys/list':
        return listSearchKeys();
      case 'gxde-ai-core/search/keys/update': {
        const parsed = z
          .object({
            provider: z.enum(SEARCH_PROVIDERS),
            key: z.string().trim().min(1).nullable(),
          })
          .safeParse(params);
        if (!parsed.success)
          throw new acp.RequestError(-32602, 'Invalid search provider or key');
        await updateSearchKey(parsed.data.provider, parsed.data.key);
        return { saved: parsed.data.key !== null };
      }
      case 'gxde-ai-core/skills/list':
      case 'gxde-ai-core/skills/install':
      case 'gxde-ai-core/skills/remove':
      case 'gxde-ai-core/skills/setEnabled':
        return handleSkillsRequest(
          method.slice(method.lastIndexOf('/') + 1),
          params ?? {},
        );
      case 'gxde-ai-core/auth/providers/list':
        return this.listProviderAccounts();
      case 'gxde-ai-core/auth/providers/billing': {
        const parsed = providerModelsParamsSchema.safeParse(params ?? {});
        if (!parsed.success)
          throw new acp.RequestError(-32602, 'Invalid billing account request');
        const store = readAccounts();
        const account = store.accounts.find(
          (item) => item.id === (parsed.data.accountId ?? store.activeId),
        );
        if (!account)
          throw new acp.RequestError(-32000, 'Provider account not found');
        const key = await loadAccountKey(account.id);
        if (!key)
          throw new acp.RequestError(-32000, 'Account API key is missing');
        return {
          accountId: account.id,
          ...(await fetchProviderBilling(account, key)),
        };
      }
      case 'gxde-ai-core/auth/providers/current':
        return this.currentProviderAccount();
      case 'gxde-ai-core/auth/providers/save':
        return this.saveProviderAccount(params);
      case 'gxde-ai-core/auth/providers/delete':
        return this.deleteProviderAccount(params);
      case 'gxde-ai-core/auth/providers/activate':
        return this.activateProviderAccount(params);
      case 'gxde-ai-core/auth/providers/models':
        return this.providerAccountModels(params);
      case 'gxde-ai-core/history/rewind': {
        const parsed = z
          .object({
            cwd: z.string().min(1),
            conversationId: z.string().min(1),
            messageIndex: z.number().int().nonnegative(),
            files: z.boolean(),
          })
          .safeParse(params);
        if (!parsed.success)
          throw new acp.RequestError(-32602, 'Invalid history rewind request');
        const request = parsed.data;
        try {
          const journal = await WorkspaceRewind.open(request.cwd);
          return await journal.rewind(
            request.conversationId,
            request.messageIndex,
            request.files,
          );
        } catch (error) {
          throw new acp.RequestError(-32000, getAcpErrorMessage(error));
        }
      }
      case 'gxde-ai-core/session/billing': {
        const { sessionId } = params;
        if (typeof sessionId !== 'string')
          throw new acp.RequestError(-32602, 'Invalid session ID');
        const session = this.sessionManager.getSession(sessionId);
        if (!session)
          throw new acp.RequestError(-32000, `Session not found: ${sessionId}`);
        return session.getBilling();
      }
      case 'gxde-ai-core/session/setProvider':
        return this.setSessionProvider(params);
      case 'gxde-ai-core/session/setReasoningEffort': {
        const { sessionId, effort } = params;
        if (
          typeof sessionId !== 'string' ||
          (effort !== null && !isReasoningEffort(effort))
        ) {
          throw new acp.RequestError(
            -32602,
            'Invalid session reasoning effort request',
          );
        }
        const session = this.sessionManager.getSession(sessionId);
        if (!session) {
          throw new acp.RequestError(-32000, `Session not found: ${sessionId}`);
        }
        session.setReasoningEffort(effort);
        return { sessionId, effort };
      }
      case 'gxde-ai-core/session/setModel':
        return this.setSessionModel(params);
      default:
        throw new acp.RequestError(-32601, `Method not found: ${method}`);
    }
  }

  /**
   * 用账号的 API Key 去供应商那边拉模型列表（GET /models）。
   * accountId 未传时也可以带 baseUrl/protocol/apiKey 表单值，
   * 供客户端在添加新账号（尚未保存）时直接拉取。
   * 不落盘：客户端决定要不要写回账号的 models。
   */
  private async providerAccountModels(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = providerModelsParamsSchema.safeParse(params ?? {});
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid params: ${parsed.error.message}`,
      );
    }

    const store = readAccounts();
    let account: ProviderAccount | undefined;
    let apiKey: string | undefined;
    if (parsed.data.accountId) {
      account = store.accounts.find(
        (item) => item.id === parsed.data.accountId,
      );
      if (!account) {
        throw new acp.RequestError(
          -32000,
          `Provider account not found: ${parsed.data.accountId}`,
        );
      }
      apiKey = await loadAccountKey(account.id);
    } else if (
      parsed.data.baseUrl !== undefined ||
      parsed.data.protocol !== undefined ||
      parsed.data.apiKey !== undefined
    ) {
      /*
       * 客户端正在添加一个尚未保存的新账号：直接用表单里的
       * 地址/协议/密钥拉模型列表，不依赖已保存的账号。
       */
      if (
        !parsed.data.baseUrl ||
        !parsed.data.protocol ||
        !parsed.data.apiKey
      ) {
        throw new acp.RequestError(
          -32602,
          'Fetching models for an unsaved account requires baseUrl, protocol and apiKey.',
        );
      }
      account = {
        id: '',
        name: '',
        providerId: 'custom',
        protocol: parsed.data.protocol,
        baseUrl: parsed.data.baseUrl,
        models: [],
        model: '',
      };
      apiKey = parsed.data.apiKey;
    } else {
      account = getActiveAccount();
      if (account) {
        apiKey = await loadAccountKey(account.id);
      }
    }
    if (!account) {
      throw new acp.RequestError(
        -32000,
        'No active provider account. Activate one first.',
      );
    }
    if (!apiKey) {
      throw new acp.RequestError(
        -32000,
        'The provider account has no API key. Save it with gxde-ai-core/auth/providers/save.',
      );
    }

    try {
      const models = await fetchProviderModelCatalog(account, apiKey);
      const configured = new Set(account.models.map((item) => item.id));
      return {
        accountId: account.id,
        protocol: account.protocol,
        baseUrl: account.baseUrl,
        currentModel: account.model,
        models: models.map((model) => ({
          ...model,
          configured: configured.has(model.id),
        })),
      };
    } catch (error) {
      throw new acp.RequestError(
        -32000,
        `Cannot list models: ${getAcpErrorMessage(error)}`,
      );
    }
  }

  private listProviderAccounts(): Record<string, unknown> {
    const store = readAccounts();
    return {
      presets: PROVIDER_PRESETS,
      accounts: store.accounts,
      billingPolicies: Object.fromEntries(
        store.accounts.map((account) => [
          account.id,
          providerBillingPolicy(account),
        ]),
      ),
      activeAccountId: store.activeId,
    };
  }

  private async currentProviderAccount(): Promise<Record<string, unknown>> {
    const account = getActiveAccount();
    if (!account) {
      return { account: null, hasApiKey: false };
    }
    const apiKey = await loadAccountKey(account.id);
    return { account, hasApiKey: Boolean(apiKey) };
  }

  private async saveProviderAccount(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = providerSaveParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid provider account: ${getAcpErrorMessage(parsed.error)}`,
      );
    }

    const account: ProviderAccount = {
      ...parsed.data.account,
      id: parsed.data.account.id ?? randomUUID(),
    };

    try {
      await saveAccount(account, parsed.data.apiKey);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }

    return { account };
  }

  private async deleteProviderAccount(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = providerIdSchema.safeParse(params);
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid provider account ID: ${getAcpErrorMessage(parsed.error)}`,
      );
    }

    const active = getActiveAccount();
    if (active?.id === parsed.data.id) {
      throw new acp.RequestError(
        -32000,
        'Switch to another account before deleting the active account.',
      );
    }

    try {
      await deleteAccount(parsed.data.id);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }

    return { deleted: true };
  }

  private activateProviderAccount(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const parsed = providerActivateParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid provider account: ${getAcpErrorMessage(parsed.error)}`,
      );
    }

    const store = readAccounts();
    if (!store.accounts.some((account) => account.id === parsed.data.id)) {
      throw new acp.RequestError(
        -32000,
        `Provider account not found: ${parsed.data.id}`,
      );
    }

    try {
      selectAccount(parsed.data.id, parsed.data.model);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }

    const active = getActiveAccount();
    return {
      activeAccountId: active?.id ?? parsed.data.id,
      account: active ?? null,
    };
  }

  private async setSessionProvider(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = sessionSetProviderParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid session provider request: ${getAcpErrorMessage(parsed.error)}`,
      );
    }

    const session = this.sessionManager.getSession(parsed.data.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32000,
        `Session not found: ${parsed.data.sessionId}`,
      );
    }

    const store = readAccounts();
    const account = store.accounts.find(
      (candidate) => candidate.id === parsed.data.providerAccountId,
    );
    if (!account) {
      throw new acp.RequestError(
        -32000,
        `Provider account not found: ${parsed.data.providerAccountId}`,
      );
    }

    const apiKey = await loadAccountKey(account.id);
    if (!apiKey) {
      throw new acp.RequestError(
        -32000,
        'Account API key is missing. Edit the account in /auth.',
      );
    }

    try {
      await session.setProvider(account, apiKey, parsed.data.model);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }

    return {
      sessionId: parsed.data.sessionId,
      providerAccountId: account.id,
      model: parsed.data.model ?? account.model,
      availableModels: account.models.map((model) => ({
        modelId: model.id,
        name: model.id,
      })),
    };
  }

  private setSessionModel(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const parsed = sessionSetModelParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new acp.RequestError(
        -32602,
        `Invalid session model request: ${getAcpErrorMessage(parsed.error)}`,
      );
    }

    const session = this.sessionManager.getSession(parsed.data.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32000,
        `Session not found: ${parsed.data.sessionId}`,
      );
    }

    try {
      session.setModel(parsed.data.modelId);
    } catch (e) {
      throw new acp.RequestError(-32000, getAcpErrorMessage(e));
    }

    return {
      sessionId: parsed.data.sessionId,
      modelId: parsed.data.modelId,
    };
  }

  async newSession(
    params: acp.NewSessionRequest,
  ): Promise<acp.NewSessionResponse> {
    return this.sessionManager.newSession(params, this.getAuthDetails());
  }

  async loadSession(
    params: acp.LoadSessionRequest,
  ): Promise<acp.LoadSessionResponse> {
    return this.sessionManager.loadSession(params, this.getAuthDetails());
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    const session = this.sessionManager.getSession(params.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32602,
        `Session not found: ${params.sessionId}`,
      );
    }
    await session.cancelPendingPrompt();
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const session = this.sessionManager.getSession(params.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32602,
        `Session not found: ${params.sessionId}`,
      );
    }
    return session.prompt(params);
  }

  async setSessionMode(
    params: acp.SetSessionModeRequest,
  ): Promise<acp.SetSessionModeResponse> {
    const session = this.sessionManager.getSession(params.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32602,
        `Session not found: ${params.sessionId}`,
      );
    }
    return session.setMode(params.modeId);
  }

  async unstable_setSessionModel(
    params: acp.SetSessionModelRequest,
  ): Promise<acp.SetSessionModelResponse> {
    const session = this.sessionManager.getSession(params.sessionId);
    if (!session) {
      throw new acp.RequestError(
        -32602,
        `Session not found: ${params.sessionId}`,
      );
    }
    return session.setModel(params.modelId);
  }
}
