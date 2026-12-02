/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ProviderAccount } from '../providers/types.js';
import { resolveModelPricing } from './pricing.js';
import {
  officialPricing,
  type PricingQuote,
  type PricingProvenance,
} from './livePricing.js';

export interface ModelPricing {
  currency: string;
  /** Prices per million tokens. Input includes cache writes unless overridden. */
  input: number;
  output: number;
  cachedRead?: number;
  cachedWrite?: number;
}

export interface BillingCharge {
  amount: number;
  currency: string;
  source: 'reported' | 'estimated';
  pricing?: ModelPricing & PricingProvenance;
}

export interface BillableUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  cacheWriteTokenCount?: number;
  thoughtsTokenCount?: number;
  requestCost?: { amount: number; currency: string };
}

export interface BillingRequest {
  id: string;
  model: string;
  accountId?: string;
  tokens: {
    input: number;
    output: number;
    cachedRead: number;
    cachedWrite: number;
  };
  charge?: BillingCharge;
}

const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One ledger per session, independent of the provider's transport protocol. */
export class UsageLedger {
  private readonly requests = new Map<string, BillingRequest>();

  async recordAsync(
    id: string,
    model: string,
    usage: BillableUsage,
    account?: ProviderAccount,
    at = new Date(),
  ): Promise<BillingRequest> {
    if (
      this.requests.has(id) ||
      (usage.requestCost &&
        Number.isFinite(usage.requestCost.amount) &&
        usage.requestCost.amount >= 0 &&
        /^[A-Z]{3}$/.test(usage.requestCost.currency)) ||
      !validCount(usage.promptTokenCount) ||
      !validCount(usage.candidatesTokenCount)
    )
      return this.record(id, model, usage, account, at);
    return this.record(
      id,
      model,
      usage,
      account,
      at,
      await officialPricing.quote(account, model, at),
    );
  }

  record(
    id: string,
    model: string,
    usage: BillableUsage,
    account?: ProviderAccount,
    at = new Date(),
    quote?: PricingQuote | null,
  ): BillingRequest {
    const previous = this.requests.get(id);
    if (previous) return structuredClone(previous);
    const input = validCount(usage.promptTokenCount)
      ? usage.promptTokenCount
      : 0;
    const output =
      (validCount(usage.candidatesTokenCount)
        ? usage.candidatesTokenCount
        : 0) +
      (validCount(usage.thoughtsTokenCount) ? usage.thoughtsTokenCount : 0);
    const cachedRead = Math.min(
      input,
      validCount(usage.cachedContentTokenCount)
        ? usage.cachedContentTokenCount
        : 0,
    );
    const cachedWrite = Math.min(
      input - cachedRead,
      validCount(usage.cacheWriteTokenCount) ? usage.cacheWriteTokenCount : 0,
    );
    const request: BillingRequest = {
      id,
      model,
      accountId: account?.id,
      tokens: { input, output, cachedRead, cachedWrite },
    };
    const reported = usage.requestCost;
    if (
      reported &&
      Number.isFinite(reported.amount) &&
      reported.amount >= 0 &&
      /^[A-Z]{3}$/.test(reported.currency)
    ) {
      request.charge = { ...reported, source: 'reported' };
    } else if (
      validCount(usage.promptTokenCount) &&
      validCount(usage.candidatesTokenCount)
    ) {
      const pricing =
        quote === undefined
          ? resolveModelPricing(account, model, at)
          : quote?.rates;
      if (pricing) {
        const amount =
          ((input - cachedRead - cachedWrite) * pricing.input +
            cachedRead * (pricing.cachedRead ?? pricing.input) +
            cachedWrite * (pricing.cachedWrite ?? pricing.input) +
            output * pricing.output) /
          1_000_000;
        if (Number.isFinite(amount))
          request.charge = {
            amount,
            currency: pricing.currency,
            source: 'estimated',
            ...(quote
              ? { pricing: { ...quote.rates, ...quote.provenance } }
              : {}),
          };
      }
    }
    this.requests.set(id, request);
    return structuredClone(request);
  }

  snapshot() {
    const totals = new Map<
      string,
      { currency: string; amount: number; reported: number; estimated: number }
    >();
    let unpricedRequests = 0;
    const tokens = { input: 0, output: 0, cachedRead: 0, cachedWrite: 0 };
    for (const request of this.requests.values()) {
      const { charge } = request;
      tokens.input += request.tokens.input;
      tokens.output += request.tokens.output;
      tokens.cachedRead += request.tokens.cachedRead;
      tokens.cachedWrite += request.tokens.cachedWrite;
      if (!charge) {
        unpricedRequests++;
        continue;
      }
      const total = totals.get(charge.currency) ?? {
        currency: charge.currency,
        amount: 0,
        reported: 0,
        estimated: 0,
      };
      total.amount += charge.amount;
      total[charge.source] += charge.amount;
      totals.set(charge.currency, total);
    }
    return {
      tokens,
      requestCount: this.requests.size,
      unpricedRequests,
      totals: [...totals.values()],
    };
  }
}
