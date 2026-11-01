/**
 * The proxy pool: which egress is live, and the evidence for it.
 *
 * The tests that matter are the ones where a wrong answer changes where traffic
 * leaves from: promoting a proxy whose last check failed, failing over on one bad
 * response, or leaving the deployment on an egress nobody chose.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BACKOFF_BASE_MS,
  FAILURE_THRESHOLD,
  ProxyPool,
  ProxyPoolError,
} from '../src/proxy-pool.js';

const quietLogger = { error() {}, warn() {}, info() {}, debug() {} };

/** A pool in a throwaway location. */
async function withPool(run) {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-proxies-'));
  const pool = new ProxyPool({ path: join(directory, 'proxies.json'), logger: quietLogger });
  try {
    return await run(pool, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('a fresh pool is on direct egress', async () => {
  await withPool(async (pool) => {
    assert.deepEqual(await pool.current(), { name: null, url: undefined });
    const listed = await pool.list();
    assert.equal(listed.live, null);
    assert.equal(listed.egress, 'direct');
  });
});

test('a URL the transport would refuse cannot enter the pool', async () => {
  await withPool(async (pool) => {
    // Each of these is rejected by `normalizeProxyUrl`, and a candidate the
    // transport cannot use is dead weight that fails at the worst moment.
    for (const url of [
      'not-a-url',
      'ftp://host:9077',
      'http://user:pass@host:9077',
      'http://host:9077/path',
      'http://host:9077?x=1',
      'socks5://host:1080',
    ]) {
      await assert.rejects(
        () => pool.add({ name: 'bad', url }),
        (error) => error instanceof ProxyPoolError && error.code === 'INVALID_URL',
        `${url} should have been refused`,
      );
    }
    // …and a bare origin is accepted.
    const good = await pool.add({ name: 'good', url: 'http://host:9077/' });
    assert.equal(good.url, 'http://host:9077');
  });
});

test('names are unique and must be usable', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await assert.rejects(
      () => pool.add({ name: 'alpha', url: 'http://b:2' }),
      (error) => error.code === 'DUPLICATE',
    );
    await assert.rejects(() => pool.add({ name: '', url: 'http://a:1' }), (error) => error.code === 'INVALID_NAME');
    await assert.rejects(
      () => pool.add({ name: 'has space', url: 'http://a:1' }),
      (error) => error.code === 'INVALID_NAME',
    );
  });
});

test('selecting a candidate makes it the live egress', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.add({ name: 'beta', url: 'http://b:2' });
    await pool.setLive('beta');
    assert.deepEqual(await pool.current(), { name: 'beta', url: 'http://b:2' });
    // Direct is still a selectable state, not an absence.
    await pool.setLive(null);
    assert.deepEqual(await pool.current(), { name: null, url: undefined });
  });
});

test('a disabled candidate cannot be selected', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.setDisabled('alpha', true);
    await assert.rejects(
      () => pool.setLive('alpha'),
      (error) => error.code === 'PROXY_DISABLED',
    );
  });
});

test('the live state survives a restart', async () => {
  await withPool(async (pool, directory) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.setLive('alpha');
    const reopened = new ProxyPool({ path: join(directory, 'proxies.json'), logger: quietLogger });
    // Egress must not silently change because the process restarted.
    assert.deepEqual(await reopened.current(), { name: 'alpha', url: 'http://a:1' });
  });
});

test('removing the live candidate falls back to direct, not to another proxy', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.add({ name: 'beta', url: 'http://b:2' });
    await pool.setLive('alpha');
    const outcome = await pool.remove('alpha');
    assert.equal(outcome.liveChanged, true);
    // Choosing another proxy on removal would be an egress change nobody asked
    // for; an obvious stop is the safer failure.
    assert.deepEqual(await pool.current(), { name: null, url: undefined });
  });
});

test('a live name that no longer exists degrades to direct on read', async () => {
  await withPool(async (pool, directory) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.setLive('alpha');
    // Simulate an operator hand-editing the file and dropping the candidate.
    const { readFile, writeFile } = await import('node:fs/promises');
    const path = join(directory, 'proxies.json');
    const raw = JSON.parse(await readFile(path, 'utf8'));
    raw.proxies = [];
    await writeFile(path, JSON.stringify(raw), 'utf8');
    const reopened = new ProxyPool({ path, logger: quietLogger });
    // A removed candidate must not make the deployment unstartable.
    assert.deepEqual(await reopened.current(), { name: null, url: undefined });
  });
});

test('a check is recorded with its outcome and latency', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.recordCheck('alpha', { ok: true, latencyMs: 42 });
    const listed = await pool.list();
    const row = listed.proxies[0];
    assert.equal(row.lastCheck.ok, true);
    assert.equal(row.lastCheck.latencyMs, 42);
    assert.equal(row.failures, 0);
  });
});

test('only the last five checks are kept', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    for (let index = 0; index < 8; index += 1) {
      await pool.recordCheck('alpha', { ok: true, latencyMs: index });
    }
    const listed = await pool.list();
    assert.equal(listed.proxies[0].history.length, 5);
    assert.equal(listed.proxies[0].history[4].latencyMs, 7);
  });
});

test('a failed check backs the candidate off on a widening interval', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.recordCheck('alpha', { ok: false, error: 'ECONNREFUSED' });
    assert.equal(pool.isSkipped('alpha'), true);
    const listed = await pool.list();
    assert.equal(listed.proxies[0].failures, 1);
    assert.ok(listed.proxies[0].skippedUntil >= Date.now() + BACKOFF_BASE_MS - 1000);
  });
});

test('a successful check clears the backoff', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.recordCheck('alpha', { ok: false });
    assert.equal(pool.isSkipped('alpha'), true);
    await pool.recordCheck('alpha', { ok: true, latencyMs: 5 });
    assert.equal(pool.isSkipped('alpha'), false);
    assert.equal((await pool.list()).proxies[0].failures, 0);
  });
});

test('failover waits for repeated failures, not one bad answer', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.add({ name: 'beta', url: 'http://b:2' });
    await pool.setLive('alpha');
    await pool.recordCheck('beta', { ok: true, latencyMs: 10 });

    // One failure is not evidence of a lost egress.
    await pool.recordCheck('alpha', { ok: false });
    assert.equal(await pool.failover(), undefined);
    assert.equal((await pool.current()).name, 'alpha');

    // Crossing the threshold is.
    for (let index = 1; index < FAILURE_THRESHOLD; index += 1) {
      await pool.recordCheck('alpha', { ok: false });
    }
    assert.equal(await pool.failover(), 'beta');
    assert.equal((await pool.current()).name, 'beta');
  });
});

test('failover will not promote a candidate whose last check failed', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.add({ name: 'beta', url: 'http://b:2' });
    await pool.setLive('alpha');
    await pool.recordCheck('beta', { ok: false, error: 'ECONNREFUSED' });
    for (let index = 0; index < FAILURE_THRESHOLD; index += 1) {
      await pool.recordCheck('alpha', { ok: false });
    }
    // Moving onto another known-bad egress would just move the outage.
    assert.equal(await pool.failover(), undefined);
    assert.equal((await pool.current()).name, 'alpha');
  });
});

test('failover does not promote a disabled candidate', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.add({ name: 'beta', url: 'http://b:2' });
    await pool.setLive('alpha');
    await pool.recordCheck('beta', { ok: true, latencyMs: 5 });
    await pool.setDisabled('beta', true);
    for (let index = 0; index < FAILURE_THRESHOLD; index += 1) {
      await pool.recordCheck('alpha', { ok: false });
    }
    assert.equal(await pool.failover(), undefined);
  });
});

test('there is no failover away from direct', async () => {
  await withPool(async (pool) => {
    await pool.add({ name: 'alpha', url: 'http://a:1' });
    await pool.recordCheck('alpha', { ok: true, latencyMs: 5 });
    // Direct has no candidate to report a failure about, so there is nothing to
    // fail over from. A deployment that never had a proxy must not acquire one.
    assert.equal(await pool.failover(), undefined);
    assert.equal((await pool.current()).name, null);
  });
});

test('a corrupt catalogue is reported rather than read as empty', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-proxies-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const path = join(directory, 'proxies.json');
    await writeFile(path, '{ nope', 'utf8');
    const pool = new ProxyPool({ path, logger: quietLogger });
    // Reading it as empty would silently move the deployment to direct.
    await assert.rejects(
      () => pool.list(),
      (error) => error instanceof ProxyPoolError && error.code === 'PROXIES_CORRUPT',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent writes do not lose a candidate', async () => {
  await withPool(async (pool) => {
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => pool.add({ name: `p${index}`, url: `http://h${index}:1` })),
    );
    const listed = await pool.list();
    assert.equal(listed.proxies.length, 6);
  });
});

test('a relay failure on the live proxy eventually moves egress', async () => {
  // The behaviour the console alone cannot provide: an outage is discovered by
  // real traffic, not by someone pressing "Check". This mirrors what the relay
  // does when a connection fails — record against the live candidate, then give
  // failover a chance.
  await withPool(async (pool) => {
    await pool.add({ name: 'dead', url: 'http://dead:1' });
    await pool.add({ name: 'alive', url: 'http://alive:1' });
    await pool.setLive('dead');
    await pool.recordCheck('alive', { ok: true, latencyMs: 8 });

    // Two failed requests are not yet enough.
    for (let index = 0; index < 2; index += 1) {
      await pool.recordCheck('dead', { ok: false, error: 'ECONNREFUSED' });
      assert.equal(await pool.failover(), undefined);
    }
    // The third crosses the threshold.
    await pool.recordCheck('dead', { ok: false, error: 'ECONNREFUSED' });
    assert.equal(await pool.failover(), 'alive');
    assert.equal((await pool.current()).name, 'alive');
  });
});
