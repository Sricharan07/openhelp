export type ProVerifyDecision = 'active' | 'revoke' | 'keep';

/**
 * Only an explicit, authoritative loss of entitlement revokes local access.
 * Transport failures, throttles and unfamiliar server responses fail open so
 * a temporary control-plane problem cannot evict a paid local user.
 */
export function classifyProVerify(status: number, body: any): ProVerifyDecision {
  const error = typeof body?.error === 'string' ? body.error : '';

  if (status === 429 || status >= 500 || status <= 0) return 'keep';
  if (error === 'account_suspended' || error === 'ip_blocked') return 'keep';
  if (error === 'subscription_inactive' || error === 'key_not_found' || error === 'invalid_key_format') {
    return 'revoke';
  }
  if (status === 200 && body?.ok === true && body?.has_pro === true) return 'active';
  if (status === 200 && body?.ok === true && body?.has_pro === false) return 'revoke';
  return 'keep';
}
