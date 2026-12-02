// Every string that goes to a log or a PR comment passes through redact().
// 1) exact replacement of registered secret values (the platform token);
// 2) shape filters: private-key blocks, JWTs, common platform tokens, Authorization/Bearer,
//    key=value passwords/tokens, user:pass@ in URLs, access_token parameters, and bare 32-char hex
//    strings (a common API-token shape). 40-char commit SHAs are unaffected (the rule needs exactly 32).

const secrets = new Set();

export function registerSecret(value) {
  const v = String(value || '').trim();
  if (v.length >= 8) secrets.add(v);
}

export function clearSecretsForTest() {
  secrets.clear();
}

const SHAPES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '***PRIVATE-KEY***'],
  [/-----BEGIN PGP PRIVATE[ ]KEY BLOCK-----[\s\S]*?(-----END PGP PRIVATE[ ]KEY BLOCK-----|$)/g, '***PRIVATE-KEY***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '***JWT***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '***'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '***'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '***'],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, '***'],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '***'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '***'],
  [/\bLTAI[0-9A-Za-z]{12,30}\b/g, '***'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '***'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, '***'],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, '***'],
  [/\b(Authorization\s*[:=]\s*)(?:Bearer|Basic|token)?\s*[^\s"'`]+/gi, '$1***'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, '$1***'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"']+:[^\s/@"']+@/gi, '$1***:***@'],
  [/\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"'`,;]{6,})/gi, '$1***'],
  [/(access_token=)[^&\s"']+/gi, '$1***'],
  [/(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])/g, '***'],
];

export function redact(text) {
  let s = String(text ?? '');
  for (const v of secrets) s = s.split(v).join('***');
  for (const [re, rep] of SHAPES) s = s.replace(re, rep);
  return s;
}
