/**
 * The cache-bypass rules for the quota gate.
 *
 * `GET /quota` is polled by the settings card, so it is cached; `?force=1` is the
 * Refresh button, so it must probe. Both decisions used to live inside
 * `lib/index.js`, which pulls in the host's `@deepseek-ai/*` peers and therefore
 * cannot be imported here at all. They are pure functions, so they moved to
 * `lib/quota-force.js` and are pinned from outside the host.
 *
 * The failure these pins protect against is concrete: with the bare read cached
 * for five minutes, Refresh inside that window returned the identical payload
 * forever and the numbers visibly never changed — while the opposite mistake,
 * letting `force` skip every brake, spends the tightly rate-limited usage
 * endpoint's budget on a stuck button.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  QUOTA_FORCE_MIN_INTERVAL_MS,
  forceRequested,
  forcedProbeBlocked,
} from '../lib/quota-force.js';

test('the floor is ten seconds', () => {
  assert.equal(QUOTA_FORCE_MIN_INTERVAL_MS, 10_000);
});

test('`?force=1` and `?force=true` ask for a probe', () => {
  for (const url of [
    '/plugins/dsh-ccsub/quota?force=1',
    '/plugins/dsh-ccsub/quota?force=true',
    '/plugins/dsh-ccsub/quota?x=2&force=1',
    '/plugins/dsh-ccsub/quota?force=1&x=2',
  ]) {
    assert.equal(forceRequested({ url }), true, url);
  }
});

test('everything else is a normal cached read', () => {
  for (const url of [
    '/plugins/dsh-ccsub/quota',
    '/plugins/dsh-ccsub/quota?force=0',
    '/plugins/dsh-ccsub/quota?force=false',
    '/plugins/dsh-ccsub/quota?force=',
    '/plugins/dsh-ccsub/quota?force=yes',
    '/plugins/dsh-ccsub/quota?force',
    '/plugins/dsh-ccsub/quota?other=1',
    '', // no url at all: a poll must still answer
    'not a url at all', // unparseable: degrade to cached, never throw
  ]) {
    assert.equal(forceRequested({ url }), false, JSON.stringify(url));
  }
  assert.equal(forceRequested(undefined), false, 'a request without a url is not forced');
  assert.equal(forceRequested({}), false, 'a request without a url is not forced');
});

test('a forced probe is served from cache only inside the floor', () => {
  const fetchedAt = 1_700_000_000_000;
  assert.equal(forcedProbeBlocked(fetchedAt, fetchedAt), true, 'the same instant is cached');
  assert.equal(
    forcedProbeBlocked(fetchedAt, fetchedAt + QUOTA_FORCE_MIN_INTERVAL_MS - 1),
    true,
    'one millisecond under the floor still answers from cache',
  );
  assert.equal(
    forcedProbeBlocked(fetchedAt, fetchedAt + QUOTA_FORCE_MIN_INTERVAL_MS),
    false,
    'the floor is inclusive: at 10s the probe is allowed',
  );
  assert.equal(
    forcedProbeBlocked(fetchedAt, fetchedAt + QUOTA_FORCE_MIN_INTERVAL_MS + 1),
    false,
    'past the floor a forced probe runs',
  );
});

test('the floor keys off the last successful probe, not the last attempt', () => {
  // `fetchedAt` is 0 until a probe *succeeds*; a failure leaves it untouched.
  // This is the distinction that must survive: an operator who just saw a 429
  // clicks Refresh and has to get a real retry, not the cached failure back.
  assert.equal(forcedProbeBlocked(0, Date.now()), false, 'no successful probe means never blocked');

  // A failed attempt twenty seconds after the last success leaves `fetchedAt`
  // where it was; the gate then reads "nothing recent succeeded" only if the
  // success itself is old. With a *recent* success the retry waits — which is
  // correct, and is exactly why the timestamp must not be advanced on failure.
  const lastSuccess = 1_700_000_000_000;
  assert.equal(
    forcedProbeBlocked(lastSuccess, lastSuccess + 2_000),
    true,
    'a recent success holds the floor even if a later attempt failed',
  );
  assert.equal(
    forcedProbeBlocked(lastSuccess, lastSuccess + 60_000),
    false,
    'an old success never blocks a forced retry',
  );
});

test('lib/index.js routes the query flag into the gate and keeps the bare read cached', () => {
  // The route itself needs the whole host, so this is a read-level pin rather
  // than an integration test. It guards the two ways the wire-up can silently
  // regress: the parsed flag being dropped on the floor, or the bare poll being
  // accidentally forced too (which would burn quota on every panel open).
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /await quotaGate\.refresh\(\{ force: forceRequested\(req\) \}\);/,
    'the quota route passes the parsed flag to the gate, so a bare GET stays cached',
  );
  assert.match(
    source,
    /if \(force && forcedProbeBlocked\(state\.fetchedAt\)\) \{\s*return;/,
    "the floor is enforced inside refresh()'s force branch, in front of the probe",
  );
  // `force` may only ever arrive from the query flag at the route; the internal
  // re-check after a reset keeps passing it explicitly.
  assert.match(
    source,
    /await refresh\(\{ force: true \}\);/,
    'the threshold-crossing re-check still forces its own probe',
  );
});
