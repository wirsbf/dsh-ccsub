/**
 * Proxy health checks: does this candidate actually forward traffic?
 *
 * ## The question being answered
 *
 * A proxy that accepts a TCP connection is not a proxy that works. It may accept
 * the connection and then fail to reach anything, may have lost its upstream
 * credentials, or may be pointed at a node that has gone away. So a check here
 * makes a real HTTP request through the candidate and reports what came back.
 *
 * ## Why the request is safe
 *
 * The target is a fixed, cheap, unauthenticated endpoint that costs nothing and
 * says nothing about the subscription: a `HEAD` to the API host's root. No token
 * is attached, so a check can neither spend quota nor reveal whether a credential
 * is valid. That separation is the whole reason this is a separate module from
 * the relay: a health check must never be a token test.
 *
 * ## Why any HTTP answer counts as reachable
 *
 * `400`, `404`, even `403` from the API host all prove the request traversed the
 * proxy and reached Anthropic. Only a transport-level failure — a refused
 * connection, a TLS error, a timeout, a proxy that rejects the CONNECT — means
 * the path is broken. Judging reachability by the HTTP status would report a
 * perfectly good proxy as dead because the endpoint answers `404` to `HEAD`.
 *
 * @module claude-server/proxy-check
 */

import { ProxyAgent, request as undiciRequest } from 'undici';

import { normalizeProxyUrl } from './transport.js';

/** Default target: the API host's root. No credential, no path, no quota. */
export const DEFAULT_CHECK_TARGET = 'https://api.anthropic.com/';

/** Default bound on one check. */
export const DEFAULT_CHECK_TIMEOUT_MS = 8000;

/**
 * Check one proxy by making a real request through it.
 *
 * @param options - `url` (the proxy), `target`, `timeoutMs`, and an optional
 *   `request` override for tests.
 * @returns whether it forwarded traffic, how long it took, and the status seen.
 */
export async function checkProxy(options = {}) {
  const proxyUrl = normalizeProxyUrl(options.url);
  if (proxyUrl === undefined) {
    return { ok: false, latencyMs: 0, error: 'INVALID_URL' };
  }
  const target = typeof options.target === 'string' && options.target.length > 0
    ? options.target
    : DEFAULT_CHECK_TARGET;
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_CHECK_TIMEOUT_MS;
  const request = typeof options.request === 'function' ? options.request : undiciRequest;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let agent;
  try {
    agent = new ProxyAgent({ uri: proxyUrl, connect: { timeout: 5000 } });
    // `HEAD` because the question is only whether the path is open: it cannot
    // yield a body, so there is nothing to read and nothing to pay for.
    const response = await request(target, {
      method: 'HEAD',
      dispatcher: agent,
      signal: controller.signal,
      // No authorization header — deliberately. See the module comment: a health
      // check must never be able to test a credential.
      headers: { accept: '*/*' },
    });
    // Drain whatever came back so the socket can be released.
    try {
      for await (const _chunk of response.body) void _chunk;
    } catch {
      // A body that cannot be read does not change the verdict.
    }
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      status: response.statusCode,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: String(error?.code ?? error?.message ?? error),
    };
  } finally {
    clearTimeout(timer);
    if (agent !== undefined) await agent.close().catch(() => {});
  }
}
