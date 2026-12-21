/**
 * Which model endpoints count as "local" (private data may be sent, zero cost).
 *
 * Loopback always does. On the cloud VM the model runs in a sibling container on the same private
 * docker network (http://ollama:11434), which is as private as loopback; the owner lists such
 * service names in JARVIS_AI_LOCAL_HOSTS. Only single-label names are accepted, so a public DNS
 * name (or an IP on another network) can never be declared local this way.
 *
 * JARVIS_AI_PROVIDER=none switches the built-in Ollama provider off: JARVIS then runs in its
 * degraded mode (no model; chat explains that no model is configured) unless a cloud provider is
 * configured and owner-authorized.
 */
type Env = Record<string, string | undefined>;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SERVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function localModelHosts(env: Env = process.env): Set<string> {
  const names = (env['JARVIS_AI_LOCAL_HOSTS'] || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return new Set(names.filter((name) => SERVICE_NAME.test(name) && name !== 'localhost'));
}

/** True for loopback and for owner-declared private service names (JARVIS_AI_LOCAL_HOSTS). */
export function isLocalModelHost(hostname: string, env: Env = process.env): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK.has(host) || localModelHosts(env).has(host);
}

/** False when the owner switched the built-in Ollama provider off (JARVIS_AI_PROVIDER=none). */
export function ollamaEnabled(env: Env = process.env): boolean {
  const value = (env['JARVIS_AI_PROVIDER'] || 'ollama').trim().toLowerCase();
  return value !== 'none' && value !== 'off';
}
