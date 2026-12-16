const COMPENSATION_TERMS = /\b(?:salary|compensation|total\s+comp|base\s+pay|pay\s+range|salary\s+range|budget(?:ed)?\s+range|hourly\s+rate|annual\s+pay|bonus|equity|stock\s+options?|rsus?|offer|ctc)\b/i;
const MONEY_AMOUNT = /(?:[$€£]\s?\d[\d,.]*|\b\d{2,3}(?:[,.]\d{3})?\s*[kK]\b)(?:\s*(?:per\s+(?:year|hour)|\/\s*(?:yr|hr)))?/;

/**
 * Detect concrete compensation evidence in a transcript turn. This is kept
 * deterministic so salary routing never depends on a network model.
 */
export function textHasCompEvidence(text: string): boolean {
  const normalized = String(text ?? '').trim();
  if (!normalized) return false;
  return COMPENSATION_TERMS.test(normalized) || MONEY_AMOUNT.test(normalized);
}
