/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ProviderAccount } from '../providers/types.js';
import type { ModelPricing } from './usage.js';

// Reviewed 2026-11-30. https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Holiday schedules:
// https://www.beijing.gov.cn/cs/gncs/zcwj/202603/t20260327_4568275.html
// https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml
const holidays: Record<number, Array<[string, string]>> = {
  2026: [
    ['01-01', '01-03'],
    ['02-15', '02-23'],
    ['04-04', '04-06'],
    ['05-01', '05-05'],
    ['06-19', '06-21'],
    ['09-25', '09-27'],
    ['10-01', '10-07'],
  ],
  2027: [
    ['01-01', '01-03'],
    ['02-05', '02-13'],
    ['04-03', '04-05'],
    ['05-01', '05-05'],
    ['06-09', '06-09'],
    ['09-15', '09-15'],
    ['10-01', '10-07'],
  ],
};

export function resolveModelPricing(
  account: ProviderAccount | undefined,
  model: string,
  at: Date,
): ModelPricing | undefined {
  const custom = account?.models.find((entry) => entry.id === model)?.pricing;
  if (custom) {
    const rates = [
      custom.input,
      custom.output,
      custom.cachedRead ?? custom.input,
      custom.cachedWrite ?? custom.input,
    ];
    return /^[A-Z]{3}$/.test(custom.currency) &&
      rates.every((rate) => Number.isFinite(rate) && rate >= 0)
      ? custom
      : undefined;
  }
  if (!account) return undefined;
  const origin = new URL(account.baseUrl).origin;
  // Reviewed 2026-12-01. Standard global inference, USD per million tokens.
  // https://docs.mistral.ai/inference/pricing?currency=usd
  // Official /v1/models confirms mistral-large-latest currently aliases Large 4.
  if (origin === 'https://api.mistral.ai') {
    if (
      ['mistral-large-latest', 'mistral-large-4', 'mistral-large-4-0'].includes(
        model,
      )
    )
      return { currency: 'USD', input: 0.7, cachedRead: 0.07, output: 2.1 };
    return undefined;
  }
  if (origin !== 'https://api.deepseek.com') return undefined;
  const flash = [
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
  ].includes(model);
  if (!flash && model !== 'deepseek-v4-pro') return undefined;
  const peak = isDeepSeekPeak(at);
  const factor = peak ? 1 : 0.5;
  return {
    currency: 'CNY',
    input: (flash ? 2 : 9) * factor,
    cachedRead: (flash ? 0.04 : 0.3) * factor,
    output: (flash ? 8 : 27) * factor,
  };
}

export function isDeepSeekPeak(at: Date): boolean {
  const beijing = new Date(at.getTime() + 8 * 60 * 60 * 1000);
  const day = beijing.getUTCDay();
  const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
  const date = beijing.toISOString().slice(5, 10);
  const holiday = holidays[beijing.getUTCFullYear()]?.some(
    ([start, end]) => date >= start && date <= end,
  );
  return (
    day >= 1 &&
    day <= 5 &&
    !holiday &&
    ((minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080))
  );
}
