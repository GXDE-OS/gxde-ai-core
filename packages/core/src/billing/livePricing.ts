/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { homedir, GEMINI_DIR } from '../utils/paths.js';
import type { ProviderAccount } from '../providers/types.js';
import type { ModelPricing } from './usage.js';
import { isDeepSeekPeak, resolveModelPricing } from './pricing.js';

export interface PricingProvenance {
  origin: 'official' | 'cache' | 'builtin' | 'configured';
  url?: string;
  retrievedAt?: string;
  asOf?: string;
  stale: boolean;
}
export interface PricingQuote {
  rates: ModelPricing;
  provenance: PricingProvenance;
}
const rateSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  input: z.number().finite().nonnegative(),
  output: z.number().finite().nonnegative(),
  cachedRead: z.number().finite().nonnegative().optional(),
  cachedWrite: z.number().finite().nonnegative().optional(),
});
const catalogSchema = z.object({
  url: z.string().url(),
  retrievedAt: z.string().datetime(),
  models: z.record(
    z.string(),
    z.object({ standard: rateSchema, offPeak: rateSchema.optional() }),
  ),
});
type Catalog = z.infer<typeof catalogSchema>;
type Provider = 'deepseek' | 'mistral';
const urls: Record<Provider, string> = {
  deepseek: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md',
  mistral: 'https://docs.mistral.ai/inference/pricing?currency=usd',
};
const TTL = 5 * 60_000;
const RETRY = 30_000;
const MAX_BYTES = 8 * 1024 * 1024;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parse the official Markdown table, including both independently published time bands. */
export function parseDeepSeekPrices(markdown: string): Catalog['models'] {
  const rows = markdown
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('|'))
    .map((line) =>
      line
        .trim()
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    );
  const header = rows.find((row) => row.includes('模型'));
  if (!header || !markdown.includes('百万 tokens'))
    throw new Error('Unknown DeepSeek pricing units');
  const result: Catalog['models'] = {};
  for (let column = 0; column < header.length; column++) {
    const model = header[column].replace(/\(\d+\)/g, '').replace(/`/g, '');
    if (!/^deepseek-[\w-]+$/.test(model)) continue;
    const rates: Record<string, Partial<ModelPricing>> = {};
    for (const row of rows) {
      const label = row.slice(0, column).join('');
      if (!label.includes('百万tokens')) continue;
      const price = /^(\d+(?:\.\d+)?)元$/.exec(row[column] ?? '');
      if (!price) throw new Error('Invalid DeepSeek token price');
      const period = label.includes('高峰时段')
        ? 'standard'
        : label.includes('空闲时段')
          ? 'offPeak'
          : 'standard';
      const direction = label.includes('缓存未命中')
        ? 'input'
        : label.includes('缓存命中')
          ? 'cachedRead'
          : label.includes('输出')
            ? 'output'
            : undefined;
      if (!direction) continue;
      const target = (rates[period] ??= { currency: 'CNY' });
      if (target[direction] !== undefined)
        throw new Error('Ambiguous DeepSeek price');
      target[direction] = Number(price[1]);
    }
    const standard = rateSchema.safeParse(rates['standard']);
    const offPeak = rates['offPeak']
      ? rateSchema.safeParse(rates['offPeak'])
      : undefined;
    if (!standard.success || (offPeak && !offPeak.success)) continue;
    if (
      offPeak &&
      !/北京时间周一至周五（不含中国法定节假日）9:00\s*-\s*12:00、14:00\s*-\s*18:00/.test(
        markdown,
      )
    )
      throw new Error('DeepSeek time-band policy changed');
    result[model] = {
      standard: standard.data,
      ...(offPeak?.success ? { offPeak: offPeak.data } : {}),
    };
  }
  if (!Object.keys(result).length) throw new Error('No DeepSeek token prices');
  // Documented backwards-compatible aliases share the current Flash tariff.
  if (result['deepseek-flash']) {
    result['deepseek-v4-flash'] = result['deepseek-flash'];
    result['deepseek-v4-flash-vision-exp'] = result['deepseek-flash'];
  }
  return result;
}

/** Decode JSON payloads embedded by the official docs. No JavaScript is evaluated. */
export function parseMistralPrices(html: string): Catalog['models'] {
  const chunks: string[] = [];
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const argument = /^self\.__next_f\.push\(([\s\S]*)\)\s*;?$/.exec(
      script[1].trim(),
    );
    if (!argument) continue;
    const payload: unknown = JSON.parse(argument[1]);
    if (Array.isArray(payload) && payload[0] === 1) {
      const chunk: unknown = payload[1];
      if (typeof chunk === 'string') chunks.push(chunk);
    }
  }
  const models: Catalog['models'] = {};
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 60) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isObject(value)) return;
    if (Array.isArray(value['modelIds']) && Array.isArray(value['pricing'])) {
      const rates: Partial<ModelPricing> = { currency: 'USD' };
      for (const row of value['pricing']) {
        if (!isObject(row) || row['unit'] !== '/M Tokens') continue;
        const direction =
          row['direction'] === 'input'
            ? 'input'
            : row['direction'] === 'output'
              ? 'output'
              : row['direction'] === 'inputCached'
                ? 'cachedRead'
                : undefined;
        const price = row['priceUsd'];
        if (!direction) continue;
        if (typeof price !== 'number' || !Number.isFinite(price) || price < 0)
          throw new Error('Invalid Mistral token price');
        if (rates[direction] !== undefined)
          throw new Error('Ambiguous Mistral tariff');
        rates[direction] = price;
      }
      const parsed = rateSchema.safeParse(rates);
      if (parsed.success)
        for (const id of value['modelIds']) {
          if (
            typeof id !== 'string' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)
          )
            continue;
          const previous = models[id]?.standard;
          if (
            previous &&
            JSON.stringify(previous) !== JSON.stringify(parsed.data)
          )
            throw new Error('Conflicting Mistral prices');
          models[id] = { standard: parsed.data };
        }
    }
    for (const item of Object.values(value)) visit(item, depth + 1);
  };
  for (const line of chunks.join('').split('\n')) {
    const record = /^[0-9a-f]+:(\[.*|\{.*)$/.exec(line);
    if (record) visit(JSON.parse(record[1]));
  }
  if (!Object.keys(models).length) throw new Error('No Mistral token prices');
  return models;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) throw new Error('Empty pricing response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_BYTES) throw new Error('Pricing response too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Public documentation only: credentials and user prompts are never sent. */
export class OfficialPricingService {
  private readonly catalogs = new Map<Provider, Catalog>();
  private readonly pending = new Map<Provider, Promise<void>>();
  private readonly nextAttempt = new Map<Provider, number>();
  constructor(
    private readonly options: {
      cacheDir?: string | false;
      now?: () => number;
      fetcher?: typeof fetch;
    } = {},
  ) {}
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private cachePath(provider: Provider): string | undefined {
    if (this.options.cacheDir === false) return undefined;
    return path.join(
      this.options.cacheDir ??
        path.join(homedir(), GEMINI_DIR, 'cache', 'pricing'),
      `${provider}.json`,
    );
  }
  private async refresh(provider: Provider): Promise<void> {
    const filename = this.cachePath(provider);
    if (!this.catalogs.has(provider) && filename) {
      try {
        const loaded = catalogSchema.parse(
          JSON.parse(await fs.readFile(filename, 'utf8')),
        );
        if (
          loaded.url === urls[provider] &&
          Date.parse(loaded.retrievedAt) <= this.now()
        )
          this.catalogs.set(provider, loaded);
      } catch {
        /* A corrupt or inaccessible cache is not a billing failure. */
      }
    }
    const cached = this.catalogs.get(provider);
    if (cached && this.now() - Date.parse(cached.retrievedAt) < TTL) return;
    if ((this.nextAttempt.get(provider) ?? 0) > this.now()) return;
    this.nextAttempt.set(provider, this.now() + RETRY);
    try {
      const response = await (this.options.fetcher ?? fetch)(urls[provider], {
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Pricing HTTP ${response.status}`);
      const body = await readLimited(response);
      const models =
        provider === 'deepseek'
          ? parseDeepSeekPrices(body)
          : parseMistralPrices(body);
      const catalog: Catalog = {
        url: urls[provider],
        retrievedAt: new Date(this.now()).toISOString(),
        models,
      };
      this.catalogs.set(provider, catalog);
      if (filename) {
        const temporary = `${filename}.${randomUUID()}.tmp`;
        try {
          await fs.mkdir(path.dirname(filename), { recursive: true });
          await fs.writeFile(temporary, JSON.stringify(catalog), {
            mode: 0o600,
          });
          await fs.rename(temporary, filename);
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => {});
        }
      }
    } catch {
      /* Keep the last validated prices, with an explicit stale marker. */
    }
  }
  async quote(
    account: ProviderAccount | undefined,
    model: string,
    at: Date,
  ): Promise<PricingQuote | null> {
    if (!account) return null;
    if (account.models.find((entry) => entry.id === model)?.pricing) {
      const rates = resolveModelPricing(account, model, at);
      return rates
        ? { rates, provenance: { origin: 'configured', stale: false } }
        : null;
    }
    const origin = new URL(account.baseUrl).origin;
    const provider =
      origin === 'https://api.deepseek.com'
        ? 'deepseek'
        : origin === 'https://api.mistral.ai'
          ? 'mistral'
          : undefined;
    if (!provider) return null;
    let request = this.pending.get(provider);
    if (!request) {
      request = this.refresh(provider).finally(() =>
        this.pending.delete(provider),
      );
      this.pending.set(provider, request);
    }
    await request;
    const catalog = this.catalogs.get(provider);
    if (catalog) {
      const entry = Object.hasOwn(catalog.models, model)
        ? catalog.models[model]
        : undefined;
      if (!entry) return null; // A successful refresh can remove a model or alias.
      return {
        rates:
          entry.offPeak && !isDeepSeekPeak(at) ? entry.offPeak : entry.standard,
        provenance: {
          origin:
            this.now() - Date.parse(catalog.retrievedAt) < TTL
              ? 'official'
              : 'cache',
          url: catalog.url,
          retrievedAt: catalog.retrievedAt,
          stale: this.now() - Date.parse(catalog.retrievedAt) >= TTL,
        },
      };
    }
    const rates = resolveModelPricing(account, model, at);
    return rates
      ? {
          rates,
          provenance: {
            origin: 'builtin',
            url: urls[provider],
            asOf: provider === 'deepseek' ? '2026-11-30' : '2026-12-01',
            stale: true,
          },
        }
      : null;
  }
}
export const officialPricing = new OfficialPricingService();
