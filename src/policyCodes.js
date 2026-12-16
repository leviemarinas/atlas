/**
 * Policy-engine codes carry the prefix PE- (2 Dec 2026), so a policy code can never be
 * mistaken for the formula code it shares a name with: PE-FIN-001 is the Final Pay Net
 * Result policy, FIN-001 the Unused Leave Conversion formula. Anything without PE- is
 * a formula. (POL- is taken by the HRM company policy documents.)
 */
export const POLICY_CODE_PREFIX = 'PE-';

const LOOKS_LIKE_CODE = /^[A-Z][A-Z0-9]{1,5}-\d{2,4}$/;

/** The policy code with its PE- prefix: added once, and only to something shaped like a code. */
export function asPolicyCode(code) {
  const text = String(code ?? '').trim().toUpperCase();
  if (!text || text.startsWith(POLICY_CODE_PREFIX)) return text;
  return LOOKS_LIKE_CODE.test(text) ? `${POLICY_CODE_PREFIX}${text}` : text;
}

/** A saved policy-code record or Policy Management rule moved to the PE- codes. */
export function withPolicyCodes(record = {}) {
  const next = { ...record };
  ['code', 'templateCode', 'policyCode', 'parameter'].forEach(key => {
    if (typeof next[key] === 'string' && next[key]) next[key] = asPolicyCode(next[key]);
  });
  return next;
}
