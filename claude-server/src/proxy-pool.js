/**
 * Proxy management: which egress path this deployment uses, and whether it works.
 *
 * ## What this is, and what it is not
 *
 * This manages **the deployment's own egress** — the one path every request takes
 * to Anthropic. It exists so an operator can hold several candidate proxies,
 * see which of them actually forwards traffic, and switch the live one without
 * editing an environment file and restarting the container.
 *
 * It is deliberately **not** a per-account egress selector. Routing each
 * subscription through a different exit is how a payment-rail or abuse system
 * decides that one person is operating many accounts, and building that would be
 * building the thing that gets accounts terminated. One deployment, one egress,
 * switched by a human who knows why.
 *
 * ## Why candidates are health-checked rather than trusted
 *
 * A proxy URL in a config file is a claim. Whether it forwards traffic is a fact
 * that changes without anyone editing the file: the upstream node goes down, the
 * credentials expire, the provider rotates an address. The check therefore makes
 * a real request through the candidate, and records the answer with a timestamp
 * so a stale `ok` is visibly stale.
 *
 * ## Why failing over is automatic but switching is not
 *
 * Losing the live proxy is an outage, and waiting for a human to notice makes it
 * a longer one. So when the live proxy fails repeatedly the pool promotes a
 * healthy candidate on its own. What it will *not* do is rotate between working
 * proxies on a timer: that would change the observed egress address for no
 * operational reason, which is exactly the signal this module must not create.
 *
 * Promotion is to a *specific* named candidate, recorded, and reported. An
 * operator reading the console can always say which egress is live and why.
 *
 * @module claude-server/proxy-pool
 */

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { normalizeProxyUrl } from './transport.js';

/** Version of the on-disk format. */
export const PROXIES_VERSION = 1;

/** Consecutive failures before the live proxy is considered lost. */
export const FAILURE_THRESHOLD = 3;

/** How long a failed candidate is skipped before it is retried. */
export const BACKOFF_BASE_MS = 30_000;

/** Backoff ceiling. A dead upstream is worth retrying, but not often. */
export const BACKOFF_MAX_MS = 15 * 60_000;

/** A proxy problem the HTTP layer can map to a status. */
export class ProxyPoolError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ProxyPoolError';
    this.code = code;
  }
}

/** Longest accepted proxy name. Names are for humans. */
const MAX_NAME_LENGTH = 48;

/** Control characters are refused in names: they break logs and tables. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Validate and normalize a proxy name.
 * @param raw - the candidate name.
 * @returns the trimmed name.
 * @throws {ProxyPoolError} `INVALID_NAME` when it is unusable.
 */
function normalizeName(raw) {
  if (typeof raw !== 'string') {
    throw new ProxyPoolError('a proxy name is required', 'INVALID_NAME');
  }
  const name = raw.trim();
  if (name.length === 0) throw new ProxyPoolError('a proxy name must not be empty', 'INVALID_NAME');
  if (name.length > MAX_NAME_LENGTH) {
    throw new ProxyPoolError(`a proxy name must be at most ${MAX_NAME_LENGTH} characters`, 'INVALID_NAME');
  }
  if (CONTROL_CHARACTERS.test(name)) {
    throw new ProxyPoolError('a proxy name must not contain control characters', 'INVALID_NAME');
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new ProxyPoolError('a proxy name may contain letters, digits, dot, dash and underscore', 'INVALID_NAME');
  }
  return name;
}

/**
 * Validate a proxy URL through the same rule the transport uses.
 *
 * Reusing `normalizeProxyUrl` matters: a URL the pool accepts but the transport
 * refuses would be a candidate that can never be promoted, and the operator would
 * find out at the worst possible moment.
 * @param raw - the candidate URL.
 * @returns the normalized origin.
 * @throws {ProxyPoolError} `INVALID_URL` when it is not a bare HTTP(S) origin.
 */
function normalizeUrl(raw) {
  const origin = normalizeProxyUrl(raw);
  if (origin === undefined) {
    throw new ProxyPoolError(
      'a proxy URL must be a bare http(s) origin such as http://host:9077 (no credentials, path, or query)',
      'INVALID_URL',
    );
  }
  return origin;
}

/** One stored candidate, normalized, or a corrupt-file error. */
function normalizeStoredProxy(record, index) {
  if (record === null || typeof record !== 'object') {
    throw new ProxyPoolError(`the proxy file entry ${index} is not an object`, 'PROXIES_CORRUPT');
  }
  const { name, url, createdAt, disabled, checks, failures } = record;
  const cleanName = normalizeName(name);
  const cleanUrl = normalizeUrl(url);
  return {
    name: cleanName,
    url: cleanUrl,
    createdAt: typeof createdAt === 'number' ? createdAt : 0,
    disabled: disabled === true,
    // The last few checks: kept because "it worked twenty minutes ago" and "it
    // has never worked" are different states, and the console should say which.
    checks: Array.isArray(checks)
      ? checks
          .filter((check) => check !== null && typeof check === 'object')
          .slice(-5)
          .map((check) => ({
            at: typeof check.at === 'number' ? check.at : 0,
            ok: check.ok === true,
            latencyMs: typeof check.latencyMs === 'number' ? check.latencyMs : null,
            ...(typeof check.error === 'string' ? { error: check.error } : {}),
          }))
      : [],
    failures: typeof failures === 'number' && Number.isFinite(failures) ? failures : 0,
  };
}

/** The public view of a candidate: everything the console renders. */
function publicProxy(proxy, now = Date.now()) {
  const lastCheck = proxy.checks.length === 0 ? undefined : proxy.checks[proxy.checks.length - 1];
  return {
    name: proxy.name,
    url: proxy.url,
    createdAt: proxy.createdAt,
    disabled: proxy.disabled === true,
    failures: proxy.failures,
    lastCheck:
      lastCheck === undefined
        ? null
        : {
            at: lastCheck.at,
            ageMs: now - lastCheck.at,
            ok: lastCheck.ok,
            latencyMs: lastCheck.latencyMs,
            ...(lastCheck.error === undefined ? {} : { error: lastCheck.error }),
          },
    history: proxy.checks.map((check) => ({ at: check.at, ok: check.ok, latencyMs: check.latencyMs })),
  };
}

/**
 * The proxy pool.
 *
 * Holds the candidates, which one is live, and the evidence for both. Persisted
 * beside the grant so a restart does not silently switch egress: whatever was
 * live when the process stopped is live when it starts, or the operator is told
 * why it could not be.
 */
export class ProxyPool {
  #path;
  #logger;
  #cache;
  #mutationChain = Promise.resolve();
  #persistChain = Promise.resolve();
  /** Per-candidate backoff: the moment it may be tried again. */
  #skipUntil = new Map();

  /**
   * @param options - `path` and a logger.
   * @throws {ProxyPoolError} when the path is missing.
   */
  constructor(options = {}) {
    if (typeof options.path !== 'string' || options.path.trim().length === 0) {
      throw new ProxyPoolError('the proxy pool needs a file path', 'PROXIES_PATH_MISSING');
    }
    this.#path = options.path;
    this.#logger = options.logger;
    this.#cache = undefined;
  }

  /** The absolute path of the pool file. */
  get path() {
    return this.#path;
  }

  /**
   * Read the pool from disk, memoized.
   *
   * A missing file is an empty pool that is in `direct` mode: a deployment that
   * never configured a proxy should not fail to start, and `direct` is what the
   * environment said anyway.
   * @returns the parsed pool.
   * @throws {ProxyPoolError} `PROXIES_CORRUPT` when the file exists but is unusable.
   */
  async #read() {
    if (this.#cache !== undefined) return this.#cache;
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#cache = { version: PROXIES_VERSION, live: null, proxies: [] };
        return this.#cache;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ProxyPoolError(`the proxy file at ${this.#path} is not valid JSON: ${String(error)}`, 'PROXIES_CORRUPT');
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.proxies)) {
      throw new ProxyPoolError(`the proxy file at ${this.#path} has no proxies array`, 'PROXIES_CORRUPT');
    }
    const proxies = parsed.proxies.map((record, index) => normalizeStoredProxy(record, index));
    // `live` names a candidate, or is null for direct. A name that no longer
    // exists degrades to direct rather than failing the file: a removed candidate
    // must not make the deployment unstartable.
    const live =
      typeof parsed.live === 'string' && proxies.some((proxy) => proxy.name === parsed.live)
        ? parsed.live
        : null;
    this.#cache = { version: PROXIES_VERSION, live, proxies };
    return this.#cache;
  }

  /** Replace the file with the current pool, atomically. */
  #write() {
    const snapshot = {
      version: PROXIES_VERSION,
      live: this.#cache?.live ?? null,
      proxies: (this.#cache?.proxies ?? []).map((proxy) => ({ ...proxy, checks: [...proxy.checks] })),
    };
    const run = async () => {
      const directory = dirname(this.#path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.${process.pid}.${Date.now()}.proxies.tmp`);
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.#path);
      await chmod(this.#path, 0o600);
    };
    const next = this.#persistChain.then(run, run);
    this.#persistChain = next.catch(() => {});
    return next;
  }

  /** Run one read-modify-write mutation, serialized against other mutations. */
  async #mutate(mutate) {
    const previous = this.#mutationChain;
    let release;
    this.#mutationChain = new Promise((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      const pool = await this.#read();
      const result = await mutate(pool);
      await this.#write();
      return result;
    } finally {
      release();
    }
  }

  /** Forget the memoized pool so the next read hits disk. */
  invalidate() {
    this.#cache = undefined;
  }

  /**
   * The current egress.
   *
   * `direct` is expressed as a null URL rather than a special candidate, because
   * that is what the transport means by direct and a second representation would
   * eventually disagree with it.
   * @returns the live candidate name and its URL, or `{ name: null, url: undefined }`.
   */
  async current() {
    const pool = await this.#read();
    if (pool.live === null) return { name: null, url: undefined };
    const proxy = pool.proxies.find((candidate) => candidate.name === pool.live);
    if (proxy === undefined || proxy.disabled) return { name: null, url: undefined };
    return { name: proxy.name, url: proxy.url };
  }

  /**
   * Every candidate plus the pool's live state.
   * @returns the console's view.
   */
  async list() {
    const pool = await this.#read();
    const now = Date.now();
    return {
      live: pool.live,
      // `direct` is a real choice, not the absence of one, so it is named.
      egress: pool.live === null ? 'direct' : pool.live,
      proxies: pool.proxies
        .map((proxy) => ({
          ...publicProxy(proxy, now),
          // Whether a failed candidate is currently being skipped, and until when.
          ...(this.#skipUntil.has(proxy.name)
            ? { skippedUntil: this.#skipUntil.get(proxy.name) }
            : {}),
        }))
        .sort((a, b) => a.createdAt - b.createdAt),
    };
  }

  /**
   * Add a candidate.
   * @param options - `name` and `url`.
   * @returns the stored candidate.
   * @throws {ProxyPoolError} `DUPLICATE` when the name is taken.
   */
  async add(options = {}) {
    const name = normalizeName(options.name);
    const url = normalizeUrl(options.url);
    const created = { name, url, createdAt: Date.now(), disabled: false, checks: [], failures: 0 };
    await this.#mutate((pool) => {
      if (pool.proxies.some((proxy) => proxy.name === name)) {
        throw new ProxyPoolError(`a proxy named ${JSON.stringify(name)} already exists`, 'DUPLICATE');
      }
      // The same URL under two names is allowed on purpose: an operator may want
      // to test one endpoint before replacing another, and the transport only
      // ever uses the live one.
      pool.proxies.push(created);
      return undefined;
    });
    this.#logger?.info('added proxy %s (%s)', name, url);
    return publicProxy(created);
  }

  /**
   * Remove a candidate.
   *
   * Removing the live one falls back to `direct` rather than choosing another:
   * an egress change that the operator did not ask for is worse than an obvious
   * stop, and the console shows the fallback.
   * @param name - the candidate name.
   * @returns whether the live egress changed as a result.
   */
  async remove(name) {
    const clean = normalizeName(name);
    const fellBack = await this.#mutate((pool) => {
      const at = pool.proxies.findIndex((proxy) => proxy.name === clean);
      if (at < 0) throw new ProxyPoolError('that proxy does not exist', 'UNKNOWN_PROXY');
      pool.proxies.splice(at, 1);
      const wasLive = pool.live === clean;
      if (wasLive) pool.live = null;
      return wasLive;
    });
    this.#skipUntil.delete(clean);
    this.#logger?.info('removed proxy %s%s', clean, fellBack ? ' (was live, fell back to direct)' : '');
    return { liveChanged: fellBack, live: fellBack ? null : (await this.current()).name };
  }

  /**
   * Enable or disable a candidate.
   *
   * Disabling the live one also falls back to direct, for the same reason
   * removing it does.
   * @param name - the candidate name.
   * @param disabled - the flag to set.
   */
  async setDisabled(name, disabled) {
    const clean = normalizeName(name);
    if (typeof disabled !== 'boolean') {
      throw new ProxyPoolError('"disabled" must be a boolean', 'INVALID_DISABLED');
    }
    return await this.#mutate((pool) => {
      const proxy = pool.proxies.find((candidate) => candidate.name === clean);
      if (proxy === undefined) throw new ProxyPoolError('that proxy does not exist', 'UNKNOWN_PROXY');
      proxy.disabled = disabled;
      if (disabled && pool.live === clean) pool.live = null;
      this.#logger?.info('%s proxy %s', disabled ? 'disabled' : 'enabled', clean);
      return publicProxy(proxy);
    });
  }

  /**
   * Make a candidate the live egress, or `null` for direct.
   *
   * Deliberately synchronous with the operator's intent: this is the one place
   * egress changes because a human said so.
   * @param name - the candidate name, or null for direct.
   */
  async setLive(name) {
    const clean = name === null || name === undefined ? null : normalizeName(name);
    return await this.#mutate((pool) => {
      if (clean !== null) {
        const proxy = pool.proxies.find((candidate) => candidate.name === clean);
        if (proxy === undefined) throw new ProxyPoolError('that proxy does not exist', 'UNKNOWN_PROXY');
        if (proxy.disabled) {
          throw new ProxyPoolError('that proxy is disabled; enable it before selecting it', 'PROXY_DISABLED');
        }
      }
      pool.live = clean;
      this.#logger?.info('live egress set to %s', clean ?? 'direct');
      return clean;
    });
  }

  /**
   * Record one health check against a candidate.
   * @param name - the candidate name.
   * @param outcome - `ok`, `latencyMs`, and an optional `error`.
   */
  async recordCheck(name, outcome) {
    const clean = normalizeName(name);
    const check = {
      at: Date.now(),
      ok: outcome?.ok === true,
      latencyMs: typeof outcome?.latencyMs === 'number' ? Math.round(outcome.latencyMs) : null,
      ...(typeof outcome?.error === 'string' ? { error: outcome.error } : {}),
    };
    await this.#mutate((pool) => {
      const proxy = pool.proxies.find((candidate) => candidate.name === clean);
      if (proxy === undefined) return undefined;
      proxy.checks.push(check);
      if (proxy.checks.length > 5) proxy.checks = proxy.checks.slice(-5);
      if (check.ok) {
        proxy.failures = 0;
        this.#skipUntil.delete(clean);
      } else {
        proxy.failures += 1;
        // Exponential backoff, so a dead upstream is retried on a widening
        // interval instead of on every tick.
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, proxy.failures - 1));
        this.#skipUntil.set(clean, Date.now() + delay);
      }
      return undefined;
    });
    return check;
  }

  /**
   * Whether a candidate may be checked now.
   * @param name - the candidate name.
   * @returns true when it is not backing off.
   */
  isSkipped(name) {
    const until = this.#skipUntil.get(name);
    return until !== undefined && until > Date.now();
  }

  /**
   * Promote a healthy candidate after the live one has failed repeatedly.
   *
   * Returns the name it switched to, or undefined when it did not switch. The
   * conditions are deliberately strict: the live proxy must have crossed the
   * failure threshold, the candidate must be enabled and not backing off, and its
   * most recent check must have succeeded. Anything looser would switch egress on
   * evidence too thin to explain to the operator afterwards.
   * @returns the promoted name, if any.
   */
  async failover() {
    const pool = await this.#read();
    if (pool.live === null) return undefined;
    const live = pool.proxies.find((proxy) => proxy.name === pool.live);
    if (live === undefined) return undefined;
    if (live.failures < FAILURE_THRESHOLD) return undefined;
    const candidate = pool.proxies.find((proxy) => {
      if (proxy.name === pool.live) return false;
      if (proxy.disabled) return false;
      if (this.isSkipped(proxy.name)) return false;
      const last = proxy.checks[proxy.checks.length - 1];
      return last !== undefined && last.ok === true;
    });
    if (candidate === undefined) return undefined;
    await this.#mutate((current) => {
      current.live = candidate.name;
      return undefined;
    });
    this.#logger?.warn(
      'proxy %s failed %d times in a row; failed over to %s',
      live.name,
      live.failures,
      candidate.name,
    );
    return candidate.name;
  }
}
