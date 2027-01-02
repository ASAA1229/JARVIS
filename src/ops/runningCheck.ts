/** Is a JARVIS core still running? Used before an offline tool changes the state (see rotateOwnerTokenCli.ts). */

const STOPPED = new Set(['ENOTFOUND', 'ECONNREFUSED']);

/**
 * Undefined when nothing can be running at the address: the name does not exist, or the connection is refused.
 * Anything else counts as running, with the reason: any HTTP answer, a timeout (too busy to answer), an unclear error.
 */
export async function signOfLife(url: string, timeoutMs = 5000): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    await response.body?.cancel();
    return `HTTP ${response.status}`;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; errors?: Array<{ code?: string }> } }).cause;
    // A name with several addresses fails with one error per address; every one of them has to say "stopped".
    const codes = cause?.errors?.length ? cause.errors.map((item) => item.code) : [cause?.code];
    if (codes.every((code) => code !== undefined && STOPPED.has(code))) return undefined;
    return codes.find((code) => code !== undefined && !STOPPED.has(code)) ?? (error as Error).name;
  }
}
