/**
 * Invitation codes: how a new user gets in.
 *
 * ## Why codes rather than open registration
 *
 * The relay spends a subscription's quota, which is a finite and shared resource.
 * An open registration endpoint is therefore an invitation for anyone who finds
 * the port to drain it, and there is no signal that distinguishes a customer from
 * a scanner. A code moves the decision to the operator, who hands out one code per
 * person they have actually decided to admit.
 *
 * ## Why only a hash is stored
 *
 * Same reasoning as `users.js`: the file sits on the credential volume, so a
 * plaintext code there is a plaintext admission ticket. Only `sha256(code)` is
 * persisted; a code is shown once, when it is minted, and cannot be recovered
 * afterwards. A lost code is replaced, not looked up.
 *
 * ## Why a code is single-use even when it is unlimited
 *
 * Two separate limits are tracked and they are not the same thing:
 *
 * - `maxUses` bounds how many people one code may admit (1 for a personal
 *   invitation, more for a batch handed to a team).
 * - `expiresAt` bounds how long the operator is willing to honour it at all.
 *
 * A code that has reached either limit is refused, and the refusal is the same
 * for both: a caller learns only "this code is not usable", never which limit it
 * hit or whether it ever existed. Distinguishing those would let someone probe
 * the operator's inventory.
 *
 * @module claude-server/invites
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Version of the on-disk format. */
export const INVITES_VERSION = 1;

/** Code prefix, so a leaked code is recognisable in a log or a screenshot. */
export const CODE_PREFIX = 'cci_';

/** Longest accepted label. Labels are for the operator, not the customer. */
const MAX_LABEL_LENGTH = 64;

/** Default lifetime of a code when the operator does not say. */
export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A code: prefix plus 16 random bytes, base64url.
 *
 * 16 bytes is 128 bits, which is far past guessable for a code that is also
 * rate-limited by its own single use. It is shorter than the 32 bytes a long-lived
 * token uses because a human may have to read it aloud or retype it.
 */
const CODE_PATTERN = /^cci_[A-Za-z0-9_-]{22}$/;

/** Control characters are refused in labels: they break logs and tables. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** An invitation failure with a stable code, mapped to a status by the HTTP layer. */
export class InvitesError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'InvitesError';
    this.code = code;
  }
}

/**
 * Hash one code for storage or comparison.
 * @param code - the plaintext code.
 * @returns the lowercase hex sha256 digest.
 */
export function hashCode(code) {
  return createHash('sha256').update(String(code), 'utf8').digest('hex');
}

/**
 * Whether a string has the shape this module issues.
 * @param code - the candidate.
 * @returns true when it could be a code from `create()`.
 */
export function isCodeShaped(code) {
  return typeof code === 'string' && CODE_PATTERN.test(code);
}

/** Validate and normalize an operator label. */
function normalizeLabel(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new InvitesError('a label must be a string', 'INVALID_LABEL');
  }
  const label = raw.trim();
  if (label.length === 0) return undefined;
  if (label.length > MAX_LABEL_LENGTH) {
    throw new InvitesError(`a label must be at most ${MAX_LABEL_LENGTH} characters`, 'INVALID_LABEL');
  }
  if (CONTROL_CHARACTERS.test(label)) {
    throw new InvitesError('a label must not contain control characters', 'INVALID_LABEL');
  }
  return label;
}

/**
 * Validate a use count.
 * @param raw - the candidate.
 * @returns the count.
 * @throws {InvitesError} `INVALID_MAX_USES` when it is not a positive integer.
 */
function normalizeMaxUses(raw) {
  if (raw === undefined || raw === null) return 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1000) {
    throw new InvitesError('maxUses must be a whole number between 1 and 1000', 'INVALID_MAX_USES');
  }
  return raw;
}

/**
 * Validate a lifetime or an absolute expiry.
 * @param raw - milliseconds from now, or an absolute epoch time.
 * @param now - the current time, for the relative form.
 * @returns the absolute expiry.
 */
function normalizeExpiry(raw, now) {
  if (raw === undefined || raw === null) return now + DEFAULT_INVITE_TTL_MS;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new InvitesError('expiresAt must be a positive epoch time', 'INVALID_EXPIRY');
  }
  // A duration and an absolute time are told apart by magnitude, and the
  // threshold has to clear every plausible duration rather than only a day.
  // A seven-day code is 604800000 ms, which a one-day cutoff read as an absolute
  // time in 1970 — the code was minted already expired, and the failure looked
  // like a broken registration route rather than a bad input.
  //
  // Epoch milliseconds today are ~1.7e12 and any duration an operator would type
  // is under ~3e10 (a year is 3.15e10), so `1e11` separates them with room on
  // both sides. A caller that really means an absolute time passes an epoch
  // value, which is far above it.
  const DURATION_CEILING_MS = 1e11;
  return raw < DURATION_CEILING_MS ? now + raw : raw;
}

/** One stored code, normalized, or a corrupt-file error. */
function normalizeStoredInvite(record, index) {
  if (record === null || typeof record !== 'object') {
    throw new InvitesError(`the invite file entry ${index} is not an object`, 'INVITES_CORRUPT');
  }
  const { id, codeHash, label, maxUses, uses, createdAt, expiresAt, disabled } = record;
  if (typeof id !== 'string' || id.length === 0) {
    throw new InvitesError(`the invite file entry ${index} has no id`, 'INVITES_CORRUPT');
  }
  if (typeof codeHash !== 'string' || !/^[0-9a-f]{64}$/.test(codeHash)) {
    throw new InvitesError(`the invite file entry ${index} has no usable hash`, 'INVITES_CORRUPT');
  }
  if (typeof maxUses !== 'number' || !Number.isInteger(maxUses) || maxUses < 1) {
    throw new InvitesError(`the invite file entry ${index} has an unusable maxUses`, 'INVITES_CORRUPT');
  }
  if (typeof uses !== 'number' || !Number.isInteger(uses) || uses < 0) {
    throw new InvitesError(`the invite file entry ${index} has an unusable uses count`, 'INVITES_CORRUPT');
  }
  return {
    id,
    codeHash,
    ...(typeof label === 'string' && label.length > 0 ? { label } : {}),
    maxUses,
    uses,
    createdAt: typeof createdAt === 'number' ? createdAt : 0,
    expiresAt: typeof expiresAt === 'number' ? expiresAt : 0,
    disabled: disabled === true,
  };
}

/**
 * Why a code is not usable, or undefined when it is.
 *
 * Kept as a separate function so the reason is available to the operator's own
 * console (which may know it) while `redeem()` returns nothing to the caller.
 * @param invite - the stored code.
 * @param now - the current time.
 * @returns a short reason, or undefined.
 */
export function unusableReason(invite, now = Date.now()) {
  if (invite.disabled === true) return 'disabled';
  if (invite.expiresAt > 0 && invite.expiresAt <= now) return 'expired';
  if (invite.uses >= invite.maxUses) return 'used';
  return undefined;
}

/** The public view of a stored code: everything except the hash. */
function publicInvite(invite, now = Date.now()) {
  return {
    id: invite.id,
    label: invite.label ?? null,
    maxUses: invite.maxUses,
    uses: invite.uses,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    disabled: invite.disabled === true,
    // Derived so the console does not have to re-derive the rule and drift from
    // the one `redeem()` enforces.
    usable: unusableReason(invite, now) === undefined,
    reason: unusableReason(invite, now) ?? null,
  };
}

/**
 * The durable invitation directory.
 *
 * Writes are atomic and serialized, reads memoized, in the same shape the other
 * directories in this server use.
 */
export class InviteDirectory {
  #path;
  #logger;
  #cache;
  #mutationChain = Promise.resolve();
  #persistChain = Promise.resolve();
  #corruptReported = false;

  /**
   * @param options - the file path and a logger.
   * @throws {InvitesError} when the path is missing.
   */
  constructor(options = {}) {
    if (typeof options.path !== 'string' || options.path.trim().length === 0) {
      throw new InvitesError('the invite directory needs a file path', 'INVITES_PATH_MISSING');
    }
    this.#path = options.path;
    this.#logger = options.logger;
    this.#cache = undefined;
  }

  /** The absolute path of the invite file. */
  get path() {
    return this.#path;
  }

  /**
   * Read the directory from disk, memoized.
   *
   * A missing file is an empty directory: a deployment that has never issued a
   * code has nobody to admit yet, and the file is created on the first write.
   * @returns the parsed directory.
   * @throws {InvitesError} `INVITES_CORRUPT` when the file cannot be used.
   */
  async #read() {
    if (this.#cache !== undefined) return this.#cache;
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#cache = { version: INVITES_VERSION, invites: [] };
        return this.#cache;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new InvitesError(`the invite file at ${this.#path} is not valid JSON: ${String(error)}`, 'INVITES_CORRUPT');
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.invites)) {
      throw new InvitesError(`the invite file at ${this.#path} has no invites array`, 'INVITES_CORRUPT');
    }
    this.#cache = {
      version: INVITES_VERSION,
      invites: parsed.invites.map((record, index) => normalizeStoredInvite(record, index)),
    };
    this.#corruptReported = false;
    return this.#cache;
  }

  /** Replace the file with the current in-memory directory, atomically. */
  #write() {
    const snapshot = {
      version: INVITES_VERSION,
      invites: (this.#cache?.invites ?? []).map((invite) => ({ ...invite })),
    };
    const run = async () => {
      const directory = dirname(this.#path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.${process.pid}.${Date.now()}.invites.tmp`);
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
      const directory = await this.#read();
      const result = await mutate(directory);
      await this.#write();
      return result;
    } finally {
      release();
    }
  }

  /** Forget the memoized directory so the next read hits disk. */
  invalidate() {
    this.#cache = undefined;
  }

  /**
   * List every code, newest first.
   * @returns public codes, without hashes.
   */
  async list() {
    const directory = await this.#read();
    const now = Date.now();
    return [...directory.invites]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((invite) => publicInvite(invite, now));
  }

  /**
   * Mint a code.
   *
   * The plaintext is returned exactly once and never stored.
   * @param options - `label`, `maxUses`, and `expiresAt` (a duration or an epoch time).
   * @returns the public code and the plaintext.
   */
  async create(options = {}) {
    const now = Date.now();
    const label = normalizeLabel(options.label);
    const maxUses = normalizeMaxUses(options.maxUses);
    const expiresAt = normalizeExpiry(options.expiresAt, now);
    const code = `${CODE_PREFIX}${randomBytes(16).toString('base64url')}`;
    const created = {
      id: '',
      codeHash: hashCode(code),
      ...(label === undefined ? {} : { label }),
      maxUses,
      uses: 0,
      createdAt: now,
      expiresAt,
      disabled: false,
    };
    await this.#mutate((directory) => {
      do {
        created.id = `inv_${randomBytes(6).toString('hex')}`;
      } while (directory.invites.some((invite) => invite.id === created.id));
      directory.invites.push(created);
      return undefined;
    });
    this.#logger?.info('minted invite %s (maxUses=%d)', created.id, created.maxUses);
    return { invite: publicInvite(created, now), code };
  }

  /**
   * Consume one use of a code.
   *
   * Every stored code is compared in constant time and the scan does not stop at
   * the first match, so the work done does not reveal whether a guess was close.
   * The use is committed only for a code that is usable, so a refused attempt
   * leaves the counter untouched.
   * @param code - the plaintext code from the registrant.
   * @returns the invite that was consumed, or undefined when the code is not usable.
   */
  async redeem(code) {
    // The format is public, so rejecting a malformed code early leaks nothing and
    // keeps arbitrary input away from the comparison.
    if (!isCodeShaped(code)) return undefined;
    const presented = Buffer.from(hashCode(code), 'hex');
    let directory;
    try {
      directory = await this.#read();
    } catch (error) {
      this.#reportCorrupt(error);
      return undefined;
    }
    let matched;
    for (const invite of directory.invites) {
      const stored = Buffer.from(invite.codeHash, 'hex');
      if (stored.length !== presented.length) continue;
      if (!timingSafeEqual(stored, presented)) continue;
      if (matched === undefined) matched = invite;
    }
    if (matched === undefined) return undefined;
    const now = Date.now();
    if (unusableReason(matched, now) !== undefined) return undefined;
    const consumed = await this.#mutate((current) => {
      // Re-find inside the mutation: another registrant may have taken the last
      // use between the scan above and this write.
      const target = current.invites.find((invite) => invite.id === matched.id);
      if (target === undefined) return undefined;
      if (unusableReason(target, now) !== undefined) return undefined;
      target.uses += 1;
      return publicInvite(target, now);
    });
    if (consumed !== undefined) {
      this.#logger?.info('redeemed invite %s (%d/%d)', consumed.id, consumed.uses, consumed.maxUses);
    }
    return consumed;
  }

  /**
   * Disable or re-enable one code.
   * @param id - the invite id.
   * @param disabled - the flag to set.
   * @returns the updated public code.
   * @throws {InvitesError} `UNKNOWN_INVITE` when the id is absent.
   */
  async setDisabled(id, disabled) {
    if (typeof disabled !== 'boolean') {
      throw new InvitesError('"disabled" must be a boolean', 'INVALID_DISABLED');
    }
    return await this.#mutate((directory) => {
      const invite = directory.invites.find((candidate) => candidate.id === id);
      if (invite === undefined) {
        throw new InvitesError('that invite does not exist', 'UNKNOWN_INVITE');
      }
      invite.disabled = disabled;
      this.#logger?.info('%s invite %s', disabled ? 'disabled' : 're-enabled', id);
      return publicInvite(invite);
    });
  }

  /**
   * Remove one code.
   * @param id - the invite id.
   * @returns true when a code was removed.
   */
  async remove(id) {
    const removed = await this.#mutate((directory) => {
      const at = directory.invites.findIndex((candidate) => candidate.id === id);
      if (at < 0) return false;
      directory.invites.splice(at, 1);
      return true;
    });
    if (removed) this.#logger?.info('removed invite %s', id);
    return removed;
  }

  /** Log a corrupt directory once, rather than on every attempt. */
  #reportCorrupt(error) {
    if (this.#corruptReported) return;
    this.#corruptReported = true;
    this.#logger?.warn(
      'the invite file at %s is unusable, so no code can be redeemed: %s',
      this.#path,
      String(error?.message ?? error),
    );
  }
}
