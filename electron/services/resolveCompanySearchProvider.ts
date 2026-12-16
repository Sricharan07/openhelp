// electron/services/resolveCompanySearchProvider.ts
// Single source of truth for the company-research search provider cascade:
//   Tavily (user key) → OpenHelp API proxy (OpenHelp key / trial token) → null (LLM-only).
// Used by both the manual profile:research-company IPC handler and the automatic
// AOT pipeline (injected via KnowledgeOrchestrator.setSearchProviderResolver),
// so the two paths cannot drift. Resolve per invocation — never cache the
// result — because keys can be added, changed, or removed mid-session.

import { TRIAL_SENTINEL_KEY } from '../config/constants';
import { CredentialsManager } from './CredentialsManager';

interface SearchProvider {
  search(query: string): Promise<unknown>;
  extractUrl?: (url: string) => Promise<unknown>;
  quotaExhausted?: boolean;
}

// Keep optional premium modules out of the public build graph. They are loaded
// only after the runtime feature gate confirms that the private submodule exists.
const loadPremiumModule = (modulePath: string): any => require(modulePath);

export function resolveCompanySearchProvider(): SearchProvider | null {
  const cm = CredentialsManager.getInstance();

  const tavilyApiKey = cm.getTavilyApiKey();
  if (tavilyApiKey) {
    const {
      TavilySearchProvider,
    } = loadPremiumModule('../../premium/electron/knowledge/TavilySearchProvider');
    return new TavilySearchProvider(tavilyApiKey);
  }

  const openhelpKey = cm.getOpenHelpApiKey();
  if (openhelpKey) {
    const {
      OpenHelpSearchProvider,
    } = loadPremiumModule('../../premium/electron/knowledge/OpenHelpSearchProvider');
    // Pass the real trial token when the key is the __trial__ sentinel so the
    // server can authenticate via x-trial-token instead of the invalid key.
    const trialToken = openhelpKey === TRIAL_SENTINEL_KEY ? cm.getTrialToken() : undefined;
    console.log('[CompanySearch] Using OpenHelp API search (no Tavily key configured)');
    return new OpenHelpSearchProvider(openhelpKey, trialToken ?? undefined);
  }

  return null;
}
