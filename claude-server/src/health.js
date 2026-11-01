/**
 * Egress health: whether the path to Anthropic actually works.
 *
 * ## Why this exists
 *
 * `/healthz` used to answer "is there a grant file" and nothing else. A grant
 * whose token has been revoked, or whose refresh token has died, satisfies that
 * check perfectly — the file is there, so the server reported `signedIn: true`
 * while every relayed request came back `401`. A deployment looked healthy for
 * hours after the credential behind it had stopped working.
 *
 * That is the worst shape a health signal can have: not merely imprecise, but
 * confidently wrong, and in the direction that stops anyone from investigating.
 *
 * ## What is measured, and what is not
 *
 * Three independent facts, because they fail independently:
 *
 * - **Grant present** — a file exists and parses. Cheap, local, no network.
 * - **Grant usable** — the token is not past its expiry and a refresh has not
 *   recently failed. Still local; a refresh is only attempted by real traffic.
 * - **Egress reachable** — the configured path (direct or proxy) can open a
 *   connection to the API host. This is a TCP/TLS reachability probe with **no
 *   credential and no API request**: it must never spend quota, must never appear
 *   in someone's usage, and must never be a way to test whether a token works.
 *
 * A revoked token is reported by the *last relay outcome*, not by probing: the
 * relay records the upstream status of the most recent request, so a stream of
 * `401`s turns the health answer false without this module sending anything.
 *
 * ## Why staleness is part of the answer
 *
 * "No request has been made for two hours" and "the last request succeeded two
 * hours ago" are different states, and an operator needs to tell them apart.
 * Every field therefore carries the moment it was observed, and a caller can see
 * that a `true` is old rather than current.
 *
 * @module claude-server/health
 */

/** How old the last relay observation may be before it stops counting as current. */
export const RELAY_OBSERVATION_TTL_MS = 30 * 60 * 1000;

/**
 * Tracks what the relay actually saw, so liveness reflects the wire.
 *
 * This is deliberately in-process and not persisted: it describes *this*
 * process's recent experience, and a value inherited from a previous process
 * would be a guess dressed as a measurement.
 */
export class EgressHealth {
  #lastSuccessAt;
  #lastFailureAt;
  #lastStatus;
  #lastErrorCode;
  #consecutiveAuthFailures = 0;

  /**
   * Record the outcome of one relayed request.
   *
   * Only two classes matter for liveness. A `401`/`403` from the upstream means
   * the credential is not accepted, which is the failure this whole module
   * exists to surface; anything else that is an error is reported but does not
   * claim the credential is bad, because a rate limit or a validation error says
   * nothing about whether the grant is valid.
   * @param status - the upstream status code, if a response was received.
   * @param errorCode - a local failure code when no response arrived (`ETIMEDOUT` and friends).
   */
  observe(status, errorCode) {
    const now = Date.now();
    if (typeof status === 'number' && status >= 200 && status < 300) {
      this.#lastSuccessAt = now;
      this.#lastStatus = status;
      this.#lastErrorCode = undefined;
      this.#consecutiveAuthFailures = 0;
      return;
    }
    this.#lastFailureAt = now;
    this.#lastStatus = status;
    this.#lastErrorCode = errorCode;
    // Only an authentication refusal says the credential is unusable. A 429 is
    // the subscription working and being rationed.
    if (status === 401 || status === 403) this.#consecutiveAuthFailures += 1;
    else this.#consecutiveAuthFailures = 0;
  }

  /**
   * The last observation, with its age.
   * @param now - the moment to evaluate at.
   * @returns the observation, or undefined when nothing has been relayed yet.
   */
  #observation(now) {
    const at = Math.max(this.#lastSuccessAt ?? 0, this.#lastFailureAt ?? 0);
    if (at === 0) return undefined;
    return {
      at,
      ageMs: now - at,
      status: this.#lastStatus,
      errorCode: this.#lastErrorCode,
      // Old observations are reported, but a caller can see they are old rather
      // than mistaking a stale success for a current one.
      stale: now - at > RELAY_OBSERVATION_TTL_MS,
    };
  }

  /**
   * Whether the credential is being refused right now.
   *
   * Two consecutive refusals, not one: a single `401` can be a transient upstream
   * fault, and flipping the whole deployment unhealthy on one bad response would
   * make the signal noisy enough to be ignored — which is how the original
   * always-true check failed in the first place.
   * @returns true when the credential has been refused at least twice running.
   */
  credentialRefused() {
    return this.#consecutiveAuthFailures >= 2;
  }

  /**
   * The full egress picture for `/healthz`.
   * @param now - the moment to evaluate at.
   * @returns the fields the health route reports.
   */
  snapshot(now = Date.now()) {
    const observation = this.#observation(now);
    return {
      credentialRefused: this.credentialRefused(),
      consecutiveAuthFailures: this.#consecutiveAuthFailures,
      ...(observation === undefined ? {} : { lastRelay: observation }),
    };
  }
}

/**
 * A connectivity check that spends nothing.
 *
 * It opens a TLS connection to the API host and closes it. No HTTP request, no
 * credential, no quota: the probe answers "can this process reach the API at
 * all", which is the question a proxy or firewall failure raises.
 *
 * Why a handshake rather than a request: a request could be refused for a hundred
 * reasons that have nothing to do with reachability (`401`, `429`, `400`), and
 * interpreting those would make this probe a token test — exactly what it must
 * not become. A completed TLS handshake proves the path is open and nothing else.
 *
 * @param options - `host`, `port`, `timeoutMs`, and a `connect` implementation.
 * @returns reachability plus how long it took, or the failure.
 */
export async function probeReachability(options = {}) {
  const host = typeof options.host === 'string' && options.host.length > 0 ? options.host : 'api.anthropic.com';
  const port = typeof options.port === 'number' ? options.port : 443;
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 5000;
  const connect = options.connect;
  const startedAt = Date.now();
  if (typeof connect !== 'function') {
    return { ok: false, error: 'no connect implementation was provided', durationMs: 0 };
  }
  let handle;
  try {
    handle = await connect({ host, port, timeoutMs });
    return { ok: true, durationMs: Date.now() - startedAt, host, port };
  } catch (error) {
    return {
      ok: false,
      durationMs: Date.now() - startedAt,
      host,
      port,
      error: String(error?.code ?? error?.message ?? error),
    };
  } finally {
    // Closing is best-effort: the probe's verdict is already decided, and a
    // close that throws must not turn a successful handshake into a failure.
    if (handle !== undefined && typeof handle.destroy === 'function') {
      try {
        handle.destroy();
      } catch {
        // Nothing left to do; the socket is being discarded either way.
      }
    }
  }
}
