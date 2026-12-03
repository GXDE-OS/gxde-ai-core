/**
 * @license
 * Copyright 2026 Google LLC
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type ToolResult,
  type SerializableConfirmationDetails,
  isSubagentProgress,
  type ToolCallConfirmationDetails,
  Kind,
  ApprovalMode,
  GEMINI_MODEL_ALIAS_AUTO,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_FLASH_LITE_MODEL,
  PREVIEW_GEMINI_3_1_MODEL,
  PREVIEW_GEMINI_MODEL,
  PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_FLASH_LITE_MODEL,
  getDisplayString,
  AuthType,
  ToolConfirmationOutcome,
  getAutoModelDescription,
  QuestionType,
  type Question,
} from '@google/gemini-cli-core';
import type * as acp from '@agentclientprotocol/sdk';
import { z } from 'zod';
import type { LoadedSettings } from '../config/settings.js';

export function hasMeta(
  obj: unknown,
): obj is { _meta?: Record<string, unknown> } {
  return typeof obj === 'object' && obj !== null && '_meta' in obj;
}

export const RequestPermissionResponseSchema = z.object({
  outcome: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('cancelled') }),
    z.object({
      outcome: z.literal('selected'),
      optionId: z.string(),
      _meta: z.record(z.unknown()).nullish(),
    }),
  ]),
});

export type ParsedPermissionResponse = z.infer<
  typeof RequestPermissionResponseSchema
>;

/**
 * `ask_user` over ACP.
 *
 * `session/request_permission` can only carry a flat list of options and,
 * coming back, a single `optionId`. That cannot express what the `ask_user`
 * tool produces: a choice question with an automatically added "Other" text
 * field, multi-select, free-form text, and up to four questions per call.
 *
 * The full question set therefore travels in the ACP reserved `_meta` field,
 * which spec-compliant clients must tolerate and capable ones can render:
 *
 *   request:  params._meta['gxde-ai-core'].askUser = { questions }
 *   response: outcome._meta['gxde-ai-core'].askUser = { answers }
 *
 * `answers` is keyed by question index, exactly like the terminal UI's
 * `ToolAskUserConfirmationPayload`. Clients that ignore `_meta` still get one
 * option per choice when a single plain-choice question was asked.
 */
export const ACP_ASK_USER_META_KEY = 'gxde-ai-core';

const ASK_USER_CHOICE_OPTION_PREFIX = 'ask_user/choice';
export const ASK_USER_SUBMIT_OPTION_ID = 'ask_user/submit';

export function toAskUserMeta(questions: Question[]): Record<string, unknown> {
  return {
    [ACP_ASK_USER_META_KEY]: {
      askUser: {
        questions: questions.map((question) => ({
          header: question.header,
          question: question.question,
          type: question.type,
          multiSelect: question.multiSelect ?? false,
          ...(question.placeholder
            ? { placeholder: question.placeholder }
            : {}),
          ...(question.options
            ? {
                options: question.options.map((option) => ({
                  label: option.label,
                  description: option.description,
                })),
              }
            : {}),
        })),
      },
    },
  };
}

/**
 * Renders the questions as Markdown so clients that only display tool call
 * content still show what is being asked.
 */
export function formatAskUserQuestions(questions: Question[]): string {
  return questions
    .map((question) => {
      const lines = [`**${question.header}**`, question.question];

      const labels = askUserChoiceLabels(question);
      labels?.forEach((label, index) => {
        const description = question.options?.find(
          (option) => option.label === label,
        )?.description;
        lines.push(
          `${index + 1}. ${label}${description ? ` — ${description}` : ''}`,
        );
      });

      if (
        question.type !== QuestionType.TEXT &&
        !question.multiSelect &&
        question.placeholder
      ) {
        lines.push(`Other: ${question.placeholder}`);
      }

      return lines.join('\n');
    })
    .join('\n\n');
}

/**
 * The permission options for an `ask_user` call. A single plain-choice
 * question is flattened into one option per choice so that clients without
 * `_meta` support can still answer the common case; everything else needs the
 * structured payload and only offers submit/cancel.
 */
export function toAskUserPermissionOptions(
  questions: Question[],
): acp.PermissionOption[] {
  const labels =
    questions.length === 1 ? askUserChoiceLabels(questions[0]) : undefined;

  const options: acp.PermissionOption[] = labels
    ? labels.map((label, index) => ({
        optionId: `${ASK_USER_CHOICE_OPTION_PREFIX}:${index}`,
        name: label,
        kind: 'allow_once' as const,
      }))
    : [
        {
          optionId: ASK_USER_SUBMIT_OPTION_ID,
          name: 'Submit answers',
          kind: 'allow_once' as const,
        },
      ];

  options.push({
    optionId: ToolConfirmationOutcome.Cancel,
    name: 'Cancel',
    kind: 'reject_once',
  });

  return options;
}

/**
 * The labels a flattened choice question offers, mirroring the terminal UI:
 * `yesno` renders Yes/No, `choice` renders its options.
 */
function askUserChoiceLabels(question: Question): string[] | undefined {
  if (question.type === QuestionType.YESNO) {
    return ['Yes', 'No'];
  }
  if (question.type !== QuestionType.CHOICE || question.multiSelect) {
    return undefined;
  }
  const labels = question.options?.map((option) => option.label);
  return labels && labels.length > 0 ? labels : undefined;
}

export function parseAskUserResponse(
  response: ParsedPermissionResponse,
  questions: Question[],
): {
  outcome: ToolConfirmationOutcome;
  answers: { [questionIndex: string]: string };
} {
  if (response.outcome.outcome === 'cancelled') {
    return { outcome: ToolConfirmationOutcome.Cancel, answers: {} };
  }

  const answers = readAskUserAnswers(response, questions.length);
  if (Object.keys(answers).length > 0) {
    return { outcome: ToolConfirmationOutcome.ProceedOnce, answers };
  }

  const { optionId } = response.outcome;

  if (optionId === ToolConfirmationOutcome.Cancel) {
    return { outcome: ToolConfirmationOutcome.Cancel, answers: {} };
  }

  const choicePrefix = `${ASK_USER_CHOICE_OPTION_PREFIX}:`;
  if (optionId.startsWith(choicePrefix)) {
    const labels =
      questions.length === 1 ? askUserChoiceLabels(questions[0]) : undefined;
    const label = labels?.[Number(optionId.slice(choicePrefix.length))];
    if (label) {
      return {
        outcome: ToolConfirmationOutcome.ProceedOnce,
        answers: { '0': label },
      };
    }
  }

  // "Submit answers", or a client that only knew how to allow: treat it as an
  // empty submission; the tool reports that the user answered nothing.
  return { outcome: ToolConfirmationOutcome.ProceedOnce, answers };
}

function readAskUserAnswers(
  response: ParsedPermissionResponse,
  questionCount: number,
): { [questionIndex: string]: string } {
  if (response.outcome.outcome !== 'selected') {
    return {};
  }

  const meta = response.outcome._meta;
  if (!meta) {
    return {};
  }

  const payload = meta[ACP_ASK_USER_META_KEY];
  if (!isRecord(payload)) {
    return {};
  }

  const askUser = payload['askUser'];
  if (!isRecord(askUser)) {
    return {};
  }

  const raw = askUser['answers'];
  if (!isRecord(raw)) {
    return {};
  }

  const answers: { [questionIndex: string]: string } = {};
  for (const [index, answer] of Object.entries(raw)) {
    const position = Number(index);
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= questionCount ||
      typeof answer !== 'string' ||
      !answer.trim()
    ) {
      continue;
    }
    answers[String(position)] = answer;
  }
  return answers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toToolCallContent(
  toolResult: ToolResult,
): acp.ToolCallContent | null {
  if (toolResult.error?.message) {
    throw new Error(toolResult.error.message);
  }

  if (isSubagentProgress(toolResult.returnDisplay)) {
    const progress = toolResult.returnDisplay;
    return {
      type: 'content',
      content: { type: 'text', text: progress.result ?? '' },
      _meta: {
        'gxde-ai-core/subagent': {
          ...progress,
          recentActivity: progress.recentActivity.map((item) => ({ ...item })),
        },
      },
    };
  }
  if (toolResult.returnDisplay) {
    if (typeof toolResult.returnDisplay === 'string') {
      return {
        type: 'content',
        content: { type: 'text', text: toolResult.returnDisplay },
      };
    } else {
      if (Array.isArray(toolResult.returnDisplay)) {
        const text = toolResult.returnDisplay
          .map((line) =>
            line
              .map((token) => token.text)
              .join('')
              .trimEnd(),
          )
          .join('\n')
          .trimEnd();
        return { type: 'content', content: { type: 'text', text } };
      }
      if ('fileName' in toolResult.returnDisplay) {
        return {
          type: 'diff',
          path:
            toolResult.returnDisplay.filePath ??
            toolResult.returnDisplay.fileName,
          oldText: toolResult.returnDisplay.originalContent,
          newText: toolResult.returnDisplay.newContent,
          _meta: {
            kind: !toolResult.returnDisplay.originalContent
              ? 'add'
              : toolResult.returnDisplay.newContent === ''
                ? 'delete'
                : 'modify',
          },
        };
      }
      return null;
    }
  } else {
    return null;
  }
}

const basicPermissionOptions = [
  {
    optionId: ToolConfirmationOutcome.ProceedOnce,
    name: 'Allow',
    kind: 'allow_once',
  },
  {
    optionId: ToolConfirmationOutcome.Cancel,
    name: 'Reject',
    kind: 'reject_once',
  },
] as const;

export function toPermissionOptions(
  confirmation: ToolCallConfirmationDetails | SerializableConfirmationDetails,
  config: Config,
  enablePermanentToolApproval: boolean = false,
): acp.PermissionOption[] {
  const disableAlwaysAllow = config.getDisableAlwaysAllow();
  const options: acp.PermissionOption[] = [];

  if (!disableAlwaysAllow) {
    switch (confirmation.type) {
      case 'edit':
        options.push({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow for this session',
          kind: 'allow_always',
        });
        if (enablePermanentToolApproval) {
          options.push({
            optionId: ToolConfirmationOutcome.ProceedAlwaysAndSave,
            name: 'Allow for this file in all future sessions',
            kind: 'allow_always',
          });
        }
        break;
      case 'exec':
        options.push({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow for this session',
          kind: 'allow_always',
        });
        if (enablePermanentToolApproval) {
          options.push({
            optionId: ToolConfirmationOutcome.ProceedAlwaysAndSave,
            name: 'Allow this command for all future sessions',
            kind: 'allow_always',
          });
        }
        break;
      case 'mcp':
        options.push(
          {
            optionId: ToolConfirmationOutcome.ProceedAlwaysServer,
            name: 'Allow all server tools for this session',
            kind: 'allow_always',
          },
          {
            optionId: ToolConfirmationOutcome.ProceedAlwaysTool,
            name: 'Allow tool for this session',
            kind: 'allow_always',
          },
        );
        if (enablePermanentToolApproval) {
          options.push({
            optionId: ToolConfirmationOutcome.ProceedAlwaysAndSave,
            name: 'Allow tool for all future sessions',
            kind: 'allow_always',
          });
        }
        break;
      case 'info':
        options.push({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow for this session',
          kind: 'allow_always',
        });
        if (enablePermanentToolApproval) {
          options.push({
            optionId: ToolConfirmationOutcome.ProceedAlwaysAndSave,
            name: 'Allow for all future sessions',
            kind: 'allow_always',
          });
        }
        break;
      case 'ask_user':
      case 'exit_plan_mode':
        // askuser and exit_plan_mode don't need "always allow" options
        break;
      default:
        // No "always allow" options for other types
        break;
    }
  }

  options.push(...basicPermissionOptions);

  // Exhaustive check
  switch (confirmation.type) {
    case 'edit':
    case 'exec':
    case 'mcp':
    case 'info':
    case 'ask_user':
    case 'exit_plan_mode':
    case 'sandbox_expansion':
      break;
    default: {
      const unreachable: never = confirmation;
      throw new Error(`Unexpected: ${unreachable}`);
    }
  }

  return options;
}

export function toAcpToolKind(kind: Kind): acp.ToolKind {
  switch (kind) {
    case Kind.Read:
    case Kind.Edit:
    case Kind.Execute:
    case Kind.Search:
    case Kind.Delete:
    case Kind.Move:
    case Kind.Think:
    case Kind.Fetch:
    case Kind.SwitchMode:
    case Kind.Other:
      return kind as acp.ToolKind;
    case Kind.Agent:
      return 'think';
    case Kind.Plan:
    case Kind.Communicate:
    default:
      return 'other';
  }
}

export function buildAvailableModes(isPlanEnabled: boolean): acp.SessionMode[] {
  const modes: acp.SessionMode[] = [
    {
      id: ApprovalMode.DEFAULT,
      name: 'Default',
      description: 'Prompts for approval',
    },
    {
      id: ApprovalMode.AUTO_EDIT,
      name: 'Auto Edit',
      description: 'Auto-approves edit tools',
    },
    {
      id: ApprovalMode.YOLO,
      name: 'YOLO',
      description: 'Auto-approves all tools',
    },
    {
      id: 'chat',
      name: 'Chat',
      description: 'Conversational mode with tools available',
    },
  ];

  if (isPlanEnabled) {
    modes.push({
      id: ApprovalMode.PLAN,
      name: 'Plan',
      description: 'Read-only mode',
    });
  }

  return modes;
}

export function buildAvailableModels(
  config: Config,
  settings: LoadedSettings,
): {
  availableModels: Array<{
    modelId: string;
    name: string;
    description?: string;
  }>;
  currentModelId: string;
} {
  const preferredModel = config.getModel() || GEMINI_MODEL_ALIAS_AUTO;
  const shouldShowPreviewModels = config.getHasAccessToPreviewModel();
  const useGemini31 = config.getGemini31LaunchedSync?.() ?? false;
  const useLatestFlash = config.hasLatestFlashGAAccess?.() ?? false;
  const useLatestFlashLite = config.hasLatestFlashLiteGAAccess?.() ?? false;
  const selectedAuthType = settings.merged.security.auth.selectedType;
  const providerAccount = config.getContentGeneratorConfig?.()?.providerAccount;
  if (providerAccount) {
    return {
      availableModels: providerAccount.models.map((model) => ({
        modelId: model.id,
        name: model.id,
      })),
      currentModelId: config.getModel(),
    };
  }

  const useCustomToolModel =
    useGemini31 && selectedAuthType === AuthType.USE_GEMINI;

  // --- DYNAMIC PATH ---
  if (
    config.getExperimentalDynamicModelConfiguration?.() === true &&
    config.getModelConfigService
  ) {
    const options = config.getModelConfigService().getAvailableModelOptions({
      useGemini3_1: useGemini31,
      useLatestFlash,
      useLatestFlashLite,
      useCustomTools: useCustomToolModel,
      hasAccessToPreview: shouldShowPreviewModels,
    });

    return {
      availableModels: options,
      currentModelId: preferredModel,
    };
  }

  // --- LEGACY PATH ---
  const mainOptions = [
    {
      value: GEMINI_MODEL_ALIAS_AUTO,
      title: getDisplayString(GEMINI_MODEL_ALIAS_AUTO),
      description: getAutoModelDescription(
        shouldShowPreviewModels,
        useGemini31,
        useLatestFlash,
      ),
    },
  ];

  const manualOptions = [
    {
      value: DEFAULT_GEMINI_MODEL,
      title: getDisplayString(DEFAULT_GEMINI_MODEL),
    },
    {
      value: DEFAULT_GEMINI_FLASH_MODEL,
      title: getDisplayString(DEFAULT_GEMINI_FLASH_MODEL),
    },
    {
      value: DEFAULT_GEMINI_FLASH_LITE_MODEL,
      title: getDisplayString(DEFAULT_GEMINI_FLASH_LITE_MODEL),
    },
  ];

  if (shouldShowPreviewModels) {
    const previewProModel = useGemini31
      ? PREVIEW_GEMINI_3_1_MODEL
      : PREVIEW_GEMINI_MODEL;

    const previewProValue = useCustomToolModel
      ? PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL
      : previewProModel;

    const previewOptions = [
      {
        value: previewProValue,
        title: getDisplayString(previewProModel),
      },
      {
        value: PREVIEW_GEMINI_FLASH_MODEL,
        title: getDisplayString(PREVIEW_GEMINI_FLASH_MODEL),
      },
    ];

    if (PREVIEW_GEMINI_FLASH_LITE_MODEL !== 'none') {
      previewOptions.push({
        value: PREVIEW_GEMINI_FLASH_LITE_MODEL,
        title: getDisplayString(PREVIEW_GEMINI_FLASH_LITE_MODEL),
      });
    }

    manualOptions.unshift(...previewOptions);
  }

  const scaleOptions = (
    options: Array<{ value: string; title: string; description?: string }>,
  ) =>
    options.map((o) => ({
      modelId: o.value,
      name: o.title,
      description: o.description,
    }));

  return {
    availableModels: [
      ...scaleOptions(mainOptions),
      ...scaleOptions(manualOptions),
    ],
    currentModelId: preferredModel,
  };
}
