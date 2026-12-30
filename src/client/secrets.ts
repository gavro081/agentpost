// Recognises files and text that probably contain secrets. It can miss things.
import { basename } from "node:path";

const SECRET_NAMES = [
  /^\.env(\..*)?$/i, /\.env$/i, /^\.envrc$/i, /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|netrc|pgpass|git-credentials|htpasswd|dockercfg|pypirc)$/i, /credentials?(\.|$)/i, /secrets?(\.|$)/i,
  /^kubeconfig/i, /\.tfvars(\.json)?$/i, /\.tfstate(\.backup)?$/i, /service[-_]?account.*\.json$/i,
];
const SECRET_FOLDERS = /(^|\/)\.(ssh|aws|gnupg|kube|docker|azure)(\/|$)/i;

export function looksSecretPath(path: string): boolean {
  const p = path.replaceAll("\\", "/").replace(/\/+$/, "");
  // `HEAD:.env` and `--from-file=.env` name the file after a separator.
  return SECRET_FOLDERS.test(p) || [p, ...p.split(/[:=]/)].some((x) => SECRET_NAMES.some((r) => r.test(basename(x))));
}

/** Exclusions for ripgrep that cover the same names as above. */
export const SEARCH_EXCLUSIONS = [
  ".env", ".env.*", "*.env", ".envrc", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.ppk",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", ".npmrc", ".netrc", ".pgpass", ".git-credentials", ".htpasswd",
  ".dockercfg", ".pypirc", "*credential", "*credential.*", "*credentials", "*credentials.*", "*secret", "*secret.*",
  "*secrets", "*secrets.*", "kubeconfig*", "*.tfvars", "*.tfvars.json", "*.tfstate", "*.tfstate.backup",
  "*service-account*.json", "*service_account*.json", "*serviceaccount*.json",
  "**/.ssh/**", "**/.aws/**", "**/.gnupg/**", "**/.kube/**", "**/.docker/**", "**/.azure/**",
].map((g) => `!${g.includes("/") ? g : `**/${g}`}`);

const SECRET_TEXT: [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an AWS key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{16,}/],
  ["a Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["an API key", /\b(sk|pk|rk)[-_](live|test|proj|ant|or)[-_A-Za-z0-9]{16,}/],
  ["a Google API key", /\bAIza[A-Za-z0-9_-]{30,}/],
  ["an agentpost token", /\b(agentpost|invite)_[A-Za-z0-9_-]{30,}/],
  ["a signed token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["a password in an address", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:(?![<$*{])[^\s:/@]{3,}@/i],
  // A value with a digit, so that `token: string` or `password=<your password>` pass.
  ["a password or key", /(password|passwd|secret|token|api[-_]?key|access[-_]?key)["']?\s*[:=]\s*["']?(?![<$*{]|process\.|os\.|env\.)(?=[^\s"',;]*\d)[^\s"',;()]{8,}/i],
];

/** What kind of secret the text seems to contain, or undefined. */
export const findSecret = (text: string): string | undefined => SECRET_TEXT.find(([, r]) => r.test(text))?.[0];
