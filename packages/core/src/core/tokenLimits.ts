/**
 * @license
 * Copyright 2025 Google LLC
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_GEMINI_FLASH_LITE_MODEL,
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_MODEL,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL,
  GEMMA_4_31B_IT_MODEL,
  GEMMA_4_26B_A4B_IT_MODEL,
} from '../config/models.js';

import type { ProviderAccount } from '../providers/types.js';
import { PROVIDER_PRESETS } from '../providers/presets.js';

type Model = string;
type TokenCount = number;

export const DEFAULT_TOKEN_LIMIT = 1_048_576;
export const GEMMA_4_TOKEN_LIMIT = 256_000;

// Reviewed 2026-12-01. https://platform.claude.com/docs/en/build-with-claude/context-windows
// Relay routing prefixes/suffixes do not change the underlying model identity.
// Only recognize known versions; unknown future models keep the generic fallback.
function claudeContextWindow(model: string): number | undefined {
  const name = model.toLowerCase().replace(/-20\d{6}(?=$|[^a-z0-9])/g, '');
  const match = name.match(
    /(?:^|[^a-z0-9])claude-(opus|sonnet|haiku|fable|mythos)-(preview|\d+(?:[-.]\d+)?)(?![a-z0-9]|[-.]\d)/,
  );
  if (!match) return undefined;
  const key = `${match[1]}-${match[2].replace('.', '-')}`;
  const longContext = new Set([
    'opus-4-6',
    'opus-4-7',
    'opus-4-8',
    'opus-5',
    'opus-5-5',
    'sonnet-4-6',
    'sonnet-5',
    'sonnet-5-5',
    'haiku-5-5',
    'fable-5',
    'fable-5-1',
    'fable-5-2',
    'mythos-preview',
    'mythos-5',
    'mythos-5-1',
    'mythos-5-2',
  ]);
  if (longContext.has(key)) return 1_000_000;
  if (
    [
      'opus-4',
      'opus-4-0',
      'opus-4-1',
      'opus-4-5',
      'sonnet-4',
      'sonnet-4-0',
      'sonnet-4-5',
      'haiku-4-5',
    ].includes(key)
  )
    return 200_000;
  return undefined;
}

export function tokenLimit(
  model: Model,
  account?: ProviderAccount,
): TokenCount {
  if (account) {
    const selected =
      account.models.find((entry) => entry.id === model) ??
      account.models.find((entry) => entry.id === account.model);
    const id = selected?.id ?? account.model;
    // /v1/models on the official endpoint reports these exact context sizes.
    // Reviewed 2026-12-01; a configured override always takes precedence.
    const mistralContext =
      new URL(account.baseUrl).origin === 'https://api.mistral.ai'
        ? [
            'mistral-large-latest',
            'mistral-large-4',
            'mistral-large-4-0',
          ].includes(id)
          ? 1_048_576
          : id === 'mistral-large-2512'
            ? 262_144
            : undefined
        : undefined;
    return (
      selected?.contextWindowSize ??
      mistralContext ??
      claudeContextWindow(id) ??
      PROVIDER_PRESETS.flatMap((preset) => preset.models).find(
        (entry) => entry.id === id && entry.contextWindowSize,
      )?.contextWindowSize ??
      (id.startsWith('gemini-') ? tokenLimit(id) : 32768)
    );
  }

  // Add other models as they become relevant or if specified by config
  // Pulled from https://ai.google.dev/gemini-api/docs/models
  switch (model) {
    case GEMMA_4_31B_IT_MODEL:
    case GEMMA_4_26B_A4B_IT_MODEL:
      return GEMMA_4_TOKEN_LIMIT;
    case PREVIEW_GEMINI_MODEL:
    case PREVIEW_GEMINI_FLASH_MODEL:
    case DEFAULT_GEMINI_MODEL:
    case DEFAULT_GEMINI_FLASH_MODEL:
    case DEFAULT_GEMINI_FLASH_LITE_MODEL:
      return 1_048_576;
    default:
      return DEFAULT_TOKEN_LIMIT;
  }
}
