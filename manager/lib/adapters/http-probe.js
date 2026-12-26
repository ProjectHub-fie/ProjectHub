/**
 * The one HTTP health probe every adapter uses.
 *
 * A probe never throws: a refused connection, a timeout and a 500 are all
 * answers the status command has to display, not exceptions that would take the
 * manager's interaction handler down with them. The error object carries only a
 * code, never the URL, because a management URL can contain a token.
 */

export const DEFAULT_HEALTH_TIMEOUT_MS = 5000;

export async function probeHttpHealth({ url, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, headers = {}, fetchImpl = globalThis.fetch } = {}) {
  if (!url) return { configured: false };
  if (typeof fetchImpl !== 'function') {
    return { configured: true, ok: false, status: null, error: { code: 'fetch_unavailable', name: 'Error' }, body: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS));
  const startedAt = Date.now();

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      signal: controller.signal,
      redirect: 'error',
    });

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    return { configured: true, ok: response.ok, status: response.status, body, error: null, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    const name = error?.name || 'Error';
    return {
      configured: true,
      ok: false,
      status: null,
      body: null,
      elapsedMs: Date.now() - startedAt,
      error: {
        name,
        code: error?.code || (name === 'AbortError' ? 'ETIMEDOUT' : 'REQUEST_FAILED'),
        // Fixed text: the original message can quote the URL.
        message: 'health probe failed',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
