/**
 * Configuration, read once at startup.
 *
 * Every value that must not be defaulted is required explicitly: a server that
 * silently picked a weak default for the client bearer, or silently fell back
 * to a direct connection, would be worse than one that refuses to start.
 *
 * @module claude-server/config
 */

import { dirname, join } from 'node:path';

/** Read a boolean-ish environment value. */
function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

/** Read a positive integer, or the fallback. */
function int(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The user file's default location: beside the grant.
 *
 * Derived from `GRANT_PATH` rather than hardcoded to `/data`, because the grant
 * is the thing the volume already exists for. A local run that points
 * `GRANT_PATH` at a scratch directory then gets its user file in the same
 * scratch directory instead of writing to a container path that does not exist
 * on the host.
 * @param grantPath - the resolved grant path.
 * @returns the default user file path.
 */
function defaultUsersPath(grantPath) {
  return join(dirname(grantPath), 'users.json');
}

/**
 * The account directory's default location: beside the grant.
 * @param grantPath - the resolved grant path.
 * @returns the default accounts file path.
 */
function defaultAccountsPath(grantPath) {
  return join(dirname(grantPath), 'accounts.json');
}

/**
 * Where accounts other than the default keep their grants.
 * @param grantPath - the resolved grant path.
 * @returns the default grants directory.
 */
function defaultGrantsDir(grantPath) {
  return join(dirname(grantPath), 'accounts');
}

/**
 * Where the invite file lives: beside the grant, like every other directory.
 * @param grantPath - the resolved grant path.
 * @returns the default invite file path.
 */
function defaultInvitesPath(grantPath) {
  return join(dirname(grantPath), 'invites.json');
}

/**
 * Where the billing ledger lives: beside the grant, like every other directory.
 * @param grantPath - the resolved grant path.
 * @returns the default ledger path.
 */
function defaultBillingPath(grantPath) {
  return join(dirname(grantPath), 'billing.json');
}

/**
 * Where the proxy catalogue lives: beside the grant, like every other directory.
 * @param grantPath - the resolved grant path.
 * @returns the default proxy file path.
 */
function defaultProxiesPath(grantPath) {
  return join(dirname(grantPath), 'proxies.json');
}

/**
 * Build the configuration from the environment.
 * @param env - the process environment.
 * @returns the configuration.
 * @throws {Error} when a required value is missing or contradictory.
 */
export function loadConfig(env = process.env) {
  const mode = String(env.UPSTREAM_MODE ?? 'proxy').trim().toLowerCase();
  if (mode !== 'proxy' && mode !== 'direct') {
    throw new Error(`UPSTREAM_MODE must be "proxy" or "direct", got ${JSON.stringify(env.UPSTREAM_MODE)}`);
  }
  const listenHost = String(env.LISTEN_HOST ?? '0.0.0.0').trim() || '0.0.0.0';
  const listenPort = int(env.LISTEN_PORT, 4710);
  const grantPath = String(env.GRANT_PATH ?? '/data/grant.json').trim();
  if (grantPath.length === 0) throw new Error('GRANT_PATH must not be empty');
  const usersPath = String(env.USERS_PATH ?? defaultUsersPath(grantPath)).trim();
  if (usersPath.length === 0) throw new Error('USERS_PATH must not be empty');
  // The account directory and the extra accounts' grants both default to
  // siblings of the legacy grant, so an upgraded deployment keeps its existing
  // volume layout and needs no new paths in its environment file. The default
  // account *is* GRANT_PATH, so nothing is moved during the upgrade.
  const accountsPath = String(env.ACCOUNTS_PATH ?? defaultAccountsPath(grantPath)).trim();
  if (accountsPath.length === 0) throw new Error('ACCOUNTS_PATH must not be empty');
  const grantsDir = String(env.GRANTS_DIR ?? defaultGrantsDir(grantPath)).trim();
  if (grantsDir.length === 0) throw new Error('GRANTS_DIR must not be empty');
  const invitesPath = String(env.INVITES_PATH ?? defaultInvitesPath(grantPath)).trim();
  if (invitesPath.length === 0) throw new Error('INVITES_PATH must not be empty');
  const billingPath = String(env.BILLING_PATH ?? defaultBillingPath(grantPath)).trim();
  if (billingPath.length === 0) throw new Error('BILLING_PATH must not be empty');
  const proxiesPath = String(env.PROXIES_PATH ?? defaultProxiesPath(grantPath)).trim();
  if (proxiesPath.length === 0) throw new Error('PROXIES_PATH must not be empty');
  return {
    listenHost,
    listenPort,
    mode,
    proxyUrl: env.PROXY_URL,
    grantPath,
    usersPath,
    accountsPath,
    grantsDir,
    invitesPath,
    billingPath,
    proxiesPath,
    clientBearer: env.CLIENT_BEARER,
    claudeCliVersion: String(env.CLAUDE_CLI_VERSION ?? '2.1.303').trim() || '2.1.303',
    // Pinned rather than read from this process: the claimed runtime must not
    // drift when the image's Node version changes, or it contradicts the
    // claude-cli User-Agent beside it.
    stainlessRuntimeVersion: String(env.STAINLESS_RUNTIME_VERSION ?? 'v22.19.0').trim() || 'v22.19.0',
    refreshSkewMs: int(env.REFRESH_SKEW_MS, 300_000),
    // Bounds how long an unauthenticated login attempt may stay pending.
    loginTtlMs: int(env.LOGIN_TTL_MS, 10 * 60 * 1000),
    sanitizeBody: bool(env.SANITIZE_BODY, true),
    // Names the piece of a prompt that stopped matching, at the cost of a digest
    // per tool, system block, and message on every request. Off by default: it
    // answers a specific question ("why did this prefix stop matching") and a
    // deployment that is not asking it should not pay for it.
    cacheDiagnostics: bool(env.CACHE_DIAGNOSTICS, false),
    // Whether billing gates the relay at all.
    //
    // Off by default, and that default is deliberate: this server was a
    // single-operator relay before it metered anything, and turning enforcement on
    // silently would strand every existing token with a zero balance. A
    // deployment that wants to charge turns it on explicitly, after granting its
    // users the funds they are owed.
    //
    // With it off, usage is still recorded — the ledger is a measurement either
    // way — but a negative balance does not refuse a request.
    billing: {
      enforce: bool(env.BILLING_ENFORCE, false),
      // Refuse registration when no usable invite exists, rather than admitting
      // anyone. Only meaningful when `enforce` is on.
      requireInvite: bool(env.BILLING_REQUIRE_INVITE, true),
    },
    logLevel: String(env.LOG_LEVEL ?? 'info').trim() || 'info',
  };
}
