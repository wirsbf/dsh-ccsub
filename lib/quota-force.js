/**
 * When a quota probe may bypass the shared cache.
 *
 * A module of its own for the same reason `quota-reply.js` is one: `lib/index.js`
 * imports the host's peer packages (`@deepseek-ai/*`), so anything that lives
 * there cannot be unit-tested in this checkout. Both decisions below are pure
 * functions of a request and of the gate's `fetchedAt`, so they belong here and
 * are pinned by `test/quota-force.test.js`.
 *
 * @module dsh-ccsub/quota-force
 */

/**
 * Shortest gap between a **forced** usage probe and the last successful one.
 *
 * `force` exists so a human pressing Refresh on the quota card sees numbers that
 * actually moved instead of the five-minute cache. It must not become an
 * unlimited probe path: the usage endpoint behind it rate-limits hard and its
 * 429s are sticky, so a stuck button or a client-side retry loop would spend
 * exactly the budget the cache exists to defend. Ten seconds is short enough
 * that a real second press of Refresh is never visibly stale and long enough
 * that a double-click (or a loop) collapses onto the cache.
 *
 * The floor keys off the last **successful** probe — `fetchedAt` is only advanced
 * by a probe that returned — never off an attempt timestamp. That is what lets an
 * operator who just saw a 429 click Refresh and get a real retry immediately
 * instead of the same cached failure for ten seconds.
 */
export const QUOTA_FORCE_MIN_INTERVAL_MS = 10_000;

/**
 * Whether a request asked for a forced probe (`?force=1` or `?force=true`).
 *
 * The host's route table matches on `URL.pathname`, so the query string arrives
 * intact on `req.url` and never reaches a route pattern. Anything other than the
 * two accepted spellings — absent, `0`, `false`, garbage, or an unparseable URL —
 * degrades to the cached read rather than failing an endpoint the card polls.
 * @param req - the incoming node request, or anything request-shaped.
 * @returns true only for the two spellings the card sends.
 */
export function forceRequested(req) {
  try {
    const value = new URL(req?.url ?? '/', 'http://localhost').searchParams.get('force');
    return value === '1' || value === 'true';
  } catch {
    return false;
  }
}

/**
 * Whether a forced probe must be served from the cache instead of probing.
 *
 * `fetchedAt` is the gate's timestamp of the last successful probe; 0 means no
 * successful probe has happened, so there is nothing to serve and probing is
 * always allowed. A failed probe leaves `fetchedAt` untouched by construction,
 * which is why this predicate never blocks a retry after an error.
 * @param fetchedAt - timestamp of the last successful probe, 0 for never.
 * @param now - the current time; defaults to `Date.now()`.
 * @returns true when the cached figures are too fresh to justify another probe.
 */
export function forcedProbeBlocked(fetchedAt, now = Date.now()) {
  if (fetchedAt === 0) return false;
  return now - fetchedAt < QUOTA_FORCE_MIN_INTERVAL_MS;
}
