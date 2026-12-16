export const NOT_FOUND_GENERAL_KNOWLEDGE = 'Not found in supplied documents · General knowledge';

export interface LiveSourceProvenanceInput {
  evidenceCount: number;
  answerability?: string;
  packedDataScopes?: readonly string[];
  sourceMaterialAvailable: boolean;
  screenAttached: boolean;
  screenWasImplicit?: boolean;
}

/** Pure renderer-label policy. The model never has to spend tokens explaining retrieval. */
export function resolveLiveSourceProvenance(input: LiveSourceProvenanceInput): string {
  const scopes = new Set(input.packedDataScopes ?? []);
  const explicitScreen = input.screenAttached && input.screenWasImplicit !== true;
  const hasReference = scopes.has('reference_files');
  const hasProfile = scopes.has('profile_history');

  if (input.evidenceCount > 0) {
    const evidenceLabel = hasReference && hasProfile ? (explicitScreen
      ? 'Screen + profile + reference files'
      : 'Profile + reference files')
      : hasReference ? (explicitScreen ? 'Screen + reference files' : 'Reference files')
        : hasProfile ? (explicitScreen ? 'Screen + profile' : 'Profile')
          : explicitScreen ? 'Screen + reference material' : 'Reference material';
    return input.answerability === 'PARTIAL'
      ? `${evidenceLabel} + General knowledge`
      : evidenceLabel;
  }

  // `answerability` describes whether the whole request can be answered, not
  // whether a supplied document supports it. A general technical question can
  // therefore be FULL with zero retrieved evidence. When reference/profile
  // material exists, zero evidence is still a document miss and must carry the
  // explicit fallback badge the user asked for.
  if (input.sourceMaterialAvailable) return NOT_FOUND_GENERAL_KNOWLEDGE;
  if (explicitScreen) return 'Screen';
  return 'General knowledge';
}
