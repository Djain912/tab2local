const ALLOWED_NAME = /^\.env\.(example|sample|template)$/;

const SECRET_NAMES = [
  /^\.env($|[^a-z])/,
  /^\.envrc$/,
  /\.env$/,
  /\.(pem|key|pfx|p12|p8|ppk|jks|keystore|kdbx?)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /^\.(ssh|aws|azure|gnupg|git|kube|docker)$/,
  /^\.(npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd)$/,
  /^_netrc$/,
  /^\.?(credentials|secrets|client_secret)/,
];

const SECRET_CONTENT = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  /^PuTTY-User-Key-File-\d/m,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36}/,
  /\bgithub_pat_[A-Za-z0-9_]{50}/,
  /\bglpat-[A-Za-z0-9_-]{20}/,
  /\bxox[abeoprs]-[A-Za-z0-9-]{20}/,
  /\bAIza[A-Za-z0-9_-]{35}/,
  /\b[sr]k_live_[A-Za-z0-9]{20}/,
  /\bsk-(ant|proj|svcacct)-[A-Za-z0-9_-]{20}/,
  /\bnpm_[A-Za-z0-9]{36}/,
  /\bpypi-AgEI[A-Za-z0-9_-]{20}/,
  /\bhf_[A-Za-z0-9]{34}/,
];

/** `name` is one path segment, as it is spelled on disk. */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return !ALLOWED_NAME.test(lower) && SECRET_NAMES.some((rule) => rule.test(lower));
}

export function hasSecretContent(text: string): boolean {
  return SECRET_CONTENT.some((rule) => rule.test(text));
}
