// electron/services/resolveCompanySearchProvider.ts
// Single source of truth for the company-research search provider cascade:
//   Tavily (user key) → OpenHelp API proxy (OpenHelp key / trial token) → null (LLM-only).
// Either provider also resolves to null when its module is not part of the build.
// Used by both the manual profile:research-company IPC handler and the automatic
// AOT pipeline (injected via KnowledgeOrchestrator.setSearchProviderResolver),
// so the two paths cannot drift. Resolve per invocation — never cache the
// result — because keys can be added, changed, or removed mid-session.

import path from 'node:path';
import { TRIAL_SENTINEL_KEY } from '../config/constants';
import { CredentialsManager } from './CredentialsManager';

interface SearchProvider {
  search(query: string): Promise<unknown>;
  extractUrl?: (url: string) => Promise<unknown>;
  quotaExhausted?: boolean;
}

// Keep optional premium modules out of the public build graph. This build does
// not include them, which means research without web search, not a failure. A
// module that exists but cannot load one of its own dependencies still throws.
function loadPremiumModule(modulePath: string): any {
  try {
    return require(modulePath);
  } catch (error: any) {
    const missing = /^Cannot find module '([^']+)'/.exec(error?.message ?? '')?.[1];
    if (error?.code !== 'MODULE_NOT_FOUND' || missing !== modulePath) throw error;
    console.log(`[CompanySearch] ${path.posix.basename(modulePath)} is not in this build; continuing without web search`);
    return null;
  }
}

export function resolveCompanySearchProvider(): SearchProvider | null {
  const cm = CredentialsManager.getInstance();

  const tavilyApiKey = cm.getTavilyApiKey();
  if (tavilyApiKey) {
    const module = loadPremiumModule('../../premium/electron/knowledge/TavilySearchProvider');
    return module && new module.TavilySearchProvider(tavilyApiKey);
  }

  const openhelpKey = cm.getOpenHelpApiKey();
  if (openhelpKey) {
    const module = loadPremiumModule('../../premium/electron/knowledge/OpenHelpSearchProvider');
    if (!module) return null;
    // Pass the real trial token when the key is the __trial__ sentinel so the
    // server can authenticate via x-trial-token instead of the invalid key.
    const trialToken = openhelpKey === TRIAL_SENTINEL_KEY ? cm.getTrialToken() : undefined;
    console.log('[CompanySearch] Using OpenHelp API search (no Tavily key configured)');
    return new module.OpenHelpSearchProvider(openhelpKey, trialToken ?? undefined);
  }

  return null;
}
