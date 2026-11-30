/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { HybridTokenStorage } from '../mcp/token-storage/hybrid-token-storage.js';
import { getKeychainServiceName } from '../utils/paths.js';

export const SEARCH_PROVIDERS = [
  'gemini',
  'dashscope',
  'deepseek',
  'exa',
  'perplexity',
] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];
const storage = new HybridTokenStorage(
  getKeychainServiceName('gxde-search-keys'),
);

export async function loadSearchKey(provider: SearchProvider) {
  return (await storage.getCredentials(provider))?.token.accessToken;
}

export async function listSearchKeys() {
  const saved = new Set(await storage.listServers());
  return {
    providers: SEARCH_PROVIDERS.map((id) => ({ id, saved: saved.has(id) })),
  };
}

export async function updateSearchKey(
  provider: SearchProvider,
  key: string | null,
) {
  if (key === null) {
    if (await storage.getCredentials(provider))
      {await storage.deleteCredentials(provider);}
  } else {
    await storage.setCredentials({
      serverName: provider,
      token: { accessToken: key, tokenType: 'Bearer' },
      updatedAt: Date.now(),
    });
  }
}
