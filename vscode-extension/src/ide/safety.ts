import { isAbsolute, posix } from 'node:path';
import { matchesExclude } from '../episodes';
import { isExcludedPath } from '../redact';

/**
 * Paths JARVIS for VS Code must never read, index, send or edit: secret-bearing files (.env*, keys, Token.txt,
 * credentials*, ...) are always protected and cannot be re-enabled; the user's extra excludes apply as well.
 */
export function isProtectedPath(path: string, extraExcludes: readonly string[] = []): boolean {
  const normalised = path.replace(/\\/g, '/');
  return isExcludedPath(normalised) || matchesExclude(normalised, extraExcludes) || normalised.split('/').some((part) => part === '.git');
}

/** Normalises an untrusted workspace-relative path; undefined when it is absolute, escapes the workspace or is empty. */
export function safeRelativePath(path: string): string | undefined {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return undefined;
  const slashed = path.trim().replace(/\\/g, '/');
  if (isAbsolute(slashed) || /^[A-Za-z]:/.test(slashed) || slashed.startsWith('~')) return undefined;
  const normalised = posix.normalize(slashed);
  if (normalised === '.' || normalised === '..' || normalised.startsWith('../') || normalised.startsWith('/')) return undefined;
  return normalised;
}

const DANGEROUS_COMMAND = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i, /\bsudo\b/i, /\bmkfs\b/i, /\bdd\s+if=/i, /\bformat\s+[a-z]:/i, /\bdel\s+\/[sq]/i,
  /\brd\s+\/s/i, /Remove-Item\b[^\n]*-Recurse/i, /\bgit\s+push\b[^\n]*(--force|-f\b)/i, /\bgit\s+reset\s+--hard/i, /\bgit\s+clean\s+-[a-z]*f/i,
  /(curl|wget|iwr|Invoke-WebRequest)[^\n|]*\|\s*(sh|bash|zsh|iex|Invoke-Expression|powershell|pwsh)/i, /\bchmod\s+-R\s+777/i, /:\(\)\s*\{/,
  /\b(shutdown|reboot)\b/i, /\bnpm\s+publish\b/i, /\bDROP\s+(TABLE|DATABASE)\b/i,
];

/** Commands matching these patterns get an extra, explicit warning before they run. Advisory: the user always decides. */
export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMAND.some((pattern) => pattern.test(command));
}

/** A command that names a secret file (cat .env, type Token.txt) is refused outright. */
export function commandNamesProtectedFile(command: string): boolean {
  return command.split(/[\s"'=<>|;&]+/).some((token) => token.length > 1 && isExcludedPath(token));
}

export function classifyKind(command: string): 'test' | 'build' | 'other' {
  if (/\b(test|jest|vitest|mocha|pytest|node --test|cargo test|go test|dotnet test|mvn test|gradle test)\b/i.test(command)) return 'test';
  if (/\b(build|compile|tsc|lint|cargo build|go build|make|mvn (package|compile)|gradle build)\b/i.test(command)) return 'build';
  return 'other';
}
