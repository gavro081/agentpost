// Recognises files and text that probably contain secrets. It can miss things.
import { basename } from "node:path";

const SECRET_NAMES = [
  /^\.env/i, /\.env$/i, /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|yarnrc\.yml|netrc|pgpass|my\.cnf|git-credentials|htpasswd|dockercfg|pypirc|vault[-_.]?(pass|token).*)$/i,
  /credentials?([-_.]|$)/i, /secrets?([-_.]|$)/i, /^(auth|token)s?\.json$/i, /^kubeconfig/i,
  /\.tfvars(\.json)?$/i, /\.tfstate(\.backup)?$/i, /service[-_]?account.*\.json$/i,
];
const SECRET_FOLDERS = /(^|\/)(\.(ssh|aws|gnupg|kube|docker|azure)|secrets?|credentials?)(\/|$)/i;

export function looksSecretPath(path: string): boolean {
  const p = path.replaceAll("\\", "/").replace(/\/+$/, "");
  // `HEAD:.env` and `--from-file=.env` name the file after a separator.
  return SECRET_FOLDERS.test(p) || /(^|\/)\.git\/config/i.test(p) || [p, ...p.split(/[:=]/)].some((x) => SECRET_NAMES.some((r) => r.test(basename(x))));
}

/** The same names as glob patterns. */
const SECRET_GLOBS = [
  ".env*", "*.env", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.ppk",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", ".npmrc", ".yarnrc.yml", ".netrc", ".pgpass", ".my.cnf", ".git-credentials",
  ".htpasswd", ".dockercfg", ".pypirc", ".vault*", "*credential", "*credentials", "*credential[-_.]*", "*credentials[-_.]*",
  "*secret", "*secrets", "*secret[-_.]*", "*secrets[-_.]*", "auth.json", "auths.json", "token.json", "tokens.json",
  "kubeconfig*", "*.tfvars", "*.tfvars.json", "*.tfstate", "*.tfstate.backup",
  "*service-account*.json", "*service_account*.json", "*serviceaccount*.json", ".git/config*",
  ...[".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", "secret", "secrets", "credential", "credentials"].map((d) => `${d}/**`),
].map((g) => `**/${g}`);
/** For ripgrep, which has no way to ignore case in a single glob, and for git. */
export const SEARCH_EXCLUSIONS = SECRET_GLOBS.map((g) => `!${g.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`)}`);
export const GIT_EXCLUSIONS = SECRET_GLOBS.map((g) => `:(exclude,icase,glob)${g}`);

const SECRET_TEXT: [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an AWS key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{16,}/],
  ["a Slack token", /\b(xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}/],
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
