/**
 * Balances, plans, and the money side of the relay.
 *
 * ## Why money is tracked here rather than in `usage.js`
 *
 * `usage.js` answers *what the traffic was worth*: tokens in, tokens out, and
 * what those tokens would have cost at list price. That is a measurement, and it
 * must stay one — the console's cache diagnostics and the account routing both
 * read it, and neither should change behaviour because a customer is behind on
 * payment.
 *
 * This module answers a different question: *what does this customer owe, and
 * what have they already paid*. Keeping the two apart means a billing bug cannot
 * corrupt the usage history, and a usage change cannot silently alter an invoice.
 *
 * ## Money is integer micro-dollars
 *
 * Every amount in this module is an integer number of **micro-dollars** (1e-6
 * USD). Floating point dollars accumulate error the moment you add thousands of
 * small per-request charges, and a balance that drifts by fractions of a cent is
 * a balance nobody can reconcile. Integers make addition exact and comparison
 * exact; the conversion to a display string happens at the edge, in
 * `formatMicros`.
 *
 * The unit is deliberately fine: a single small request can cost well under one
 * cent, and rounding each one up to a cent would overcharge by an order of
 * magnitude.
 *
 * ## Plans
 *
 * A plan is a monthly allowance: a price, a recurring credit, and a period. Usage
 * inside the credit is covered by the price; usage past it is charged per token
 * at the configured multiplier. That is the "套餐 + 超出按量" model, and it is
 * expressed as data rather than as branches in the charge path, so adding a
 * second plan is a config change.
 *
 * ## Why the ledger is append-only
 *
 * A balance is a derived value: it is the sum of every entry. Storing the balance
 * as the source of truth and mutating it in place would lose the audit trail the
 * first time two writes raced, and an operator reconciling a customer's complaint
 * would have no way to reconstruct what happened. Entries are therefore never
 * edited; a correction is a new entry that offsets the old one.
 *
 * @module claude-server/billing
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Version of the on-disk format. A shape change bumps this. */
export const BILLING_VERSION = 1;

/** One dollar, in this module's unit. */
export const MICROS_PER_USD = 1_000_000;

/** The days a monthly plan period lasts. */
export const PLAN_PERIOD_DAYS = 30;

/**
 * A billing failure with a stable code.
 *
 * The HTTP layer maps `code` to a status rather than parsing a message, the same
 * contract `UsersError` and `GrantError` follow.
 */
export class BillingError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
  }
}

/**
 * The plan catalogue.
 *
 * `creditMicros` is the recurring monthly allowance granted at the start of each
 * period; `includedMicros` is how much usage the price already covers. They are
 * separate because a plan can legitimately grant more credit than its price
 * (a promotional month) or cover less (a metered plan whose price is a floor).
 *
 * Rates are in micro-dollars per **API-equivalent dollar** of usage, so a
 * multiplier of 1.5 charges 1.5x list price. Expressed this way the catalogue
 * survives a price-table change in `pricing.js`: the multiplier is a business
 * decision, not a token count.
 */
export const PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    priceMicros: 0,
    creditMicros: 0,
    includedMicros: 0,
    overageMultiplier: 1,
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    priceMicros: 10 * MICROS_PER_USD,
    creditMicros: 12 * MICROS_PER_USD,
    includedMicros: 10 * MICROS_PER_USD,
    overageMultiplier: 1.4,
  },
  standard: {
    id: 'standard',
    name: 'Standard',
    priceMicros: 30 * MICROS_PER_USD,
    creditMicros: 38 * MICROS_PER_USD,
    includedMicros: 30 * MICROS_PER_USD,
    overageMultiplier: 1.3,
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceMicros: 100 * MICROS_PER_USD,
    creditMicros: 135 * MICROS_PER_USD,
    includedMicros: 100 * MICROS_PER_USD,
    overageMultiplier: 1.2,
  },
};

/** The plan a user with no explicit assignment is on. */
export const DEFAULT_PLAN_ID = 'free';

/** The kinds of ledger entry. Every kind is money in (positive) or out (negative). */
export const ENTRY_KINDS = new Set([
  // An operator added funds by hand. The only kind the console can create today.
  'topup',
  // The periodic grant a plan carries.
  'grant',
  // Money spent on relayed traffic.
  'charge',
  // An operator correction. Carries a note explaining itself.
  'adjustment',
  // A refund against a charge.
  'refund',
]);

/**
 * Convert a float dollar amount to integer micro-dollars.
 *
 * Rounds half away from zero rather than truncating, because truncation on a
 * positive charge under-bills and on a negative one over-refunds. The caller
 * passes values derived from `pricing.costOf`, which is already a float.
 * @param value - the amount in USD.
 * @returns the amount in micro-dollars, or undefined when not a finite number.
 */
export function toMicros(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const scaled = value * MICROS_PER_USD;
  // Symmetric rounding, not `Math.round`: that rounds a half toward +Infinity,
  // so -0.5 would become 0 and sit one micro-dollar away from +0.5 becoming 1.
  // A bill must not depend on the sign of an amount in that way, so the half is
  // taken away from zero on both sides.
  const micros = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled);
  // `-Math.round(0.4)` is `-0`, and negative zero is not `0` under `Object.is`,
  // does not survive a JSON round trip as itself, and prints as `-0` on a
  // statement. Normalizing here keeps every downstream comparison honest.
  return micros === 0 ? 0 : micros;
}

/**
 * Convert integer micro-dollars to a float dollar amount.
 *
 * Only for display and for handing a figure to `pricing.formatUsd`. Never feed
 * the result back into arithmetic that is meant to be exact.
 * @param micros - the amount in micro-dollars.
 * @returns the amount in USD.
 */
export function toUsd(micros) {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return 0;
  return micros / MICROS_PER_USD;
}

/**
 * Render micro-dollars for a human.
 *
 * Small amounts keep four decimals, because a customer's first few requests cost
 * fractions of a cent and "$0.00" reads as "not working".
 * @param micros - the amount in micro-dollars.
 * @returns a dollar string, or an em dash for a non-finite value.
 */
export function formatMicros(micros) {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return '—';
  const usd = Math.abs(micros) / MICROS_PER_USD;
  const sign = micros < 0 ? '-' : '';
  return usd < 1 ? `${sign}$${usd.toFixed(4)}` : `${sign}$${usd.toFixed(2)}`;
}

/** Whether a value names a plan in the catalogue. */
export function isPlanId(value) {
  return typeof value === 'string' && Object.hasOwn(PLANS, value);
}

/**
 * The plan for an id, falling back to the default.
 *
 * A stored plan id that is no longer in the catalogue must not make a user
 * unloadable: a retired plan degrades to the default rather than throwing, which
 * is what keeps a catalogue edit from locking people out.
 * @param id - the plan id, possibly unknown.
 * @returns the plan record.
 */
export function planFor(id) {
  return Object.hasOwn(PLANS, id) ? PLANS[id] : PLANS[DEFAULT_PLAN_ID];
}

/**
 * Validate a plan id supplied by an operator.
 * @param value - the candidate.
 * @returns the id.
 * @throws {BillingError} `UNKNOWN_PLAN` when it is not in the catalogue.
 */
export function normalizePlanId(value) {
  if (!isPlanId(value)) {
    const known = Object.keys(PLANS).join(', ');
    throw new BillingError(`plan must be one of: ${known}`, 'UNKNOWN_PLAN');
  }
  return value;
}

/**
 * Normalize an operator-supplied amount in micro-dollars.
 *
 * The console sends micros directly rather than dollars, so a hand-entered
 * "$12.50" cannot arrive as `12.499999999`. The amount must be a non-zero
 * integer: a zero-value entry is a mistake, and allowing it would litter the
 * ledger with no-ops.
 * @param value - the candidate amount.
 * @param options - `allowNegative` for corrections.
 * @returns the amount.
 * @throws {BillingError} `INVALID_AMOUNT` when it is not a usable figure.
 */
export function normalizeAmount(value, options = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new BillingError('an amount must be a whole number of micro-dollars', 'INVALID_AMOUNT');
  }
  if (value === 0) {
    throw new BillingError('an amount must not be zero', 'INVALID_AMOUNT');
  }
  if (value < 0 && options.allowNegative !== true) {
    throw new BillingError('an amount must be positive here', 'INVALID_AMOUNT');
  }
  return value;
}

/** Normalize a free-text note. Empty notes are dropped rather than stored as ''. */
function normalizeNote(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new BillingError('a note must be a string', 'INVALID_NOTE');
  }
  const text = raw.trim();
  if (text.length === 0) return undefined;
  if (text.length > 500) {
    throw new BillingError('a note must be at most 500 characters', 'INVALID_NOTE');
  }
  return text;
}

/**
 * The cost a charge applies to one call.
 *
 * Two numbers matter and they are different: `listMicros` is what the traffic was
 * worth, and `chargedMicros` is what the customer is billed. Inside a plan's
 * included amount they are equal (the plan price already covered it); past that,
 * the overage multiplier applies.
 *
 * @param listMicros - the API-equivalent value of the call, in micro-dollars.
 * @param usedMicros - usage already charged this period, before this call.
 * @param plan - the plan record.
 * @returns the figures for one entry.
 */
export function priceCall(listMicros, usedMicros, plan) {
  const included = typeof plan?.includedMicros === 'number' ? plan.includedMicros : 0;
  const multiplier = typeof plan?.overageMultiplier === 'number' ? plan.overageMultiplier : 1;
  // How much of this call falls inside the included amount. A call that straddles
  // the boundary is split: the part up to the line is charged at 1x, the rest at
  // the multiplier. Charging the whole call at the overage rate for crossing by
  // one token would be a cliff, and charging none of it would let a customer
  // avoid the multiplier forever with a large enough final call.
  const room = Math.max(0, included - usedMicros);
  const inside = Math.min(listMicros, room);
  const outside = listMicros - inside;
  const overage = Math.round(outside * multiplier);
  return {
    listMicros,
    includedMicros: inside,
    overageMicros: overage,
    chargedMicros: inside + overage,
  };
}

/**
 * Build a fresh ledger entry.
 *
 * The id is random rather than sequential: two servers writing to the same file
 * (a rolling restart) must not collide, and nothing needs the order of ids.
 * @param fields - kind, amountMicros, and optional attribution.
 * @returns the entry.
 */
function makeEntry(fields) {
  const kind = fields.kind;
  if (!ENTRY_KINDS.has(kind)) {
    throw new BillingError(`unknown ledger entry kind ${JSON.stringify(kind)}`, 'INVALID_KIND');
  }
  const amount = normalizeAmount(fields.amountMicros, {
    allowNegative: kind === 'charge' || kind === 'adjustment' || kind === 'refund',
  });
  return {
    id: `b_${randomBytes(6).toString('hex')}`,
    kind,
    amountMicros: amount,
    at: typeof fields.at === 'number' ? fields.at : Date.now(),
    ...(fields.userId === undefined ? {} : { userId: fields.userId }),
    ...(fields.accountId === undefined ? {} : { accountId: fields.accountId }),
    ...(fields.model === undefined ? {} : { model: fields.model }),
    ...(fields.note === undefined ? {} : { note: fields.note }),
    // Which period this entry belongs to, so a monthly allowance can be granted
    // exactly once per period without a separate cursor table.
    ...(fields.periodKey === undefined ? {} : { periodKey: fields.periodKey }),
  };
}

/**
 * The period key for a moment in time.
 *
 * A plan period is a rolling 30 days from an anchor, not a calendar month: that
 * makes "grant the allowance once per period" a pure function of the anchor and
 * the clock, with no state to fall out of sync. The anchor is the moment the user
 * joined the plan.
 * @param anchorMs - period zero starts here.
 * @param nowMs - the moment to place.
 * @returns the zero-based period index.
 */
export function periodKeyFor(anchorMs, nowMs = Date.now()) {
  if (typeof anchorMs !== 'number' || !Number.isFinite(anchorMs)) return 0;
  const span = PLAN_PERIOD_DAYS * 24 * 60 * 60 * 1000;
  const elapsed = nowMs - anchorMs;
  if (elapsed < 0) return 0;
  return Math.floor(elapsed / span);
}

/**
 * The durable ledger.
 *
 * One file holding every entry, written atomically and serialized in-process, in
 * the same shape `UserDirectory` and `AccountDirectory` already use. The balance
 * is never stored: `balanceOf()` sums the entries, so a partial write cannot
 * leave a balance that disagrees with its history.
 *
 * ## Why per-user subscription state is derived, not stored
 *
 * The plan a user is on, and when their current period started, are the only
 * facts that need storing. Everything else — the credit they have been granted,
 * what they have spent, how much included allowance is left — is a fold over the
 * entries for this user. Storing those too would give two places to disagree, and
 * a disagreement between a stored balance and its ledger is the worst possible
 * billing bug: nobody can tell which one is wrong.
 *
 * @module claude-server/billing
 */
export class BillingLedger {
  #path;
  #logger;
  #cache;
  #mutationChain = Promise.resolve();
  #persistChain = Promise.resolve();

  /**
   * @param options - `path` (`billing.json`) and a logger.
   * @throws {BillingError} when the path is missing.
   */
  constructor(options = {}) {
    if (typeof options.path !== 'string' || options.path.trim().length === 0) {
      throw new BillingError('the ledger needs a file path', 'BILLING_PATH_MISSING');
    }
    this.#path = options.path;
    this.#logger = options.logger;
    this.#cache = undefined;
  }

  /** The absolute path of the ledger file. */
  get path() {
    return this.#path;
  }

  /**
   * Read the ledger from disk, memoized.
   *
   * A missing file is an empty ledger rather than an error: a deployment that has
   * never billed anyone should not fail to start, and the file is created on the
   * first write.
   * @returns the parsed ledger.
   * @throws {BillingError} `BILLING_CORRUPT` when the file exists but cannot be used.
   */
  async #read() {
    if (this.#cache !== undefined) return this.#cache;
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#cache = { version: BILLING_VERSION, entries: [], subscriptions: {} };
        return this.#cache;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new BillingError(`the ledger at ${this.#path} is not valid JSON: ${String(error)}`, 'BILLING_CORRUPT');
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      throw new BillingError(`the ledger at ${this.#path} has no entries array`, 'BILLING_CORRUPT');
    }
    this.#cache = {
      version: BILLING_VERSION,
      entries: parsed.entries.map((entry, index) => this.#normalizeEntry(entry, index)),
      subscriptions:
        parsed.subscriptions !== null && typeof parsed.subscriptions === 'object' && !Array.isArray(parsed.subscriptions)
          ? Object.fromEntries(
              Object.entries(parsed.subscriptions).map(([userId, record]) => [
                userId,
                this.#normalizeSubscription(record, userId),
              ]),
            )
          : {},
    };
    return this.#cache;
  }

  /** One stored entry, normalized, or a corrupt-file error. */
  #normalizeEntry(entry, index) {
    if (entry === null || typeof entry !== 'object') {
      throw new BillingError(`the ledger entry ${index} is not an object`, 'BILLING_CORRUPT');
    }
    const { id, kind, amountMicros, at } = entry;
    if (typeof id !== 'string' || id.length === 0) {
      throw new BillingError(`the ledger entry ${index} has no id`, 'BILLING_CORRUPT');
    }
    if (!ENTRY_KINDS.has(kind)) {
      throw new BillingError(`the ledger entry ${index} has an unknown kind`, 'BILLING_CORRUPT');
    }
    if (typeof amountMicros !== 'number' || !Number.isInteger(amountMicros) || amountMicros === 0) {
      throw new BillingError(`the ledger entry ${index} has an unusable amount`, 'BILLING_CORRUPT');
    }
    if (typeof at !== 'number' || !Number.isFinite(at)) {
      throw new BillingError(`the ledger entry ${index} has no timestamp`, 'BILLING_CORRUPT');
    }
    return {
      id,
      kind,
      amountMicros,
      at,
      ...(typeof entry.userId === 'string' ? { userId: entry.userId } : {}),
      ...(typeof entry.accountId === 'string' ? { accountId: entry.accountId } : {}),
      ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
      ...(typeof entry.periodKey === 'number' ? { periodKey: entry.periodKey } : {}),
    };
  }

  /** One stored subscription, normalized. */
  #normalizeSubscription(record, userId) {
    if (record === null || typeof record !== 'object') {
      throw new BillingError(`the subscription for ${userId} is not an object`, 'BILLING_CORRUPT');
    }
    // An unknown plan degrades to the default rather than failing the file: see
    // `planFor`. A retired plan id must not make the ledger unreadable.
    const planId = isPlanId(record.planId) ? record.planId : DEFAULT_PLAN_ID;
    const since = typeof record.since === 'number' && Number.isFinite(record.since) ? record.since : 0;
    return { planId, since };
  }

  /** Replace the file with the current in-memory ledger, atomically. */
  #write() {
    const snapshot = {
      version: BILLING_VERSION,
      entries: (this.#cache?.entries ?? []).map((entry) => ({ ...entry })),
      subscriptions: Object.fromEntries(
        Object.entries(this.#cache?.subscriptions ?? {}).map(([userId, record]) => [userId, { ...record }]),
      ),
    };
    const run = async () => {
      const directory = dirname(this.#path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.${process.pid}.${Date.now()}.billing.tmp`);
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
      const ledger = await this.#read();
      const result = await mutate(ledger);
      await this.#write();
      return result;
    } finally {
      release();
    }
  }

  /** Forget the memoized ledger so the next read hits disk. */
  invalidate() {
    this.#cache = undefined;
  }

  /**
   * Every entry, oldest first.
   *
   * Sorted on read rather than on write so an operator hand-editing the file into
   * an odd order still gets a coherent statement.
   * @returns the entries.
   */
  async entries() {
    const ledger = await this.#read();
    return [...ledger.entries].sort((a, b) => a.at - b.at);
  }

  /**
   * The subscription state of one user.
   *
   * A user with no stored subscription is on the default plan, anchored at `0`.
   * That is deliberate: a user who is migrated from before billing existed should
   * not be granted a plan period retroactively from their join date, because the
   * first period would then be already expired.
   * @param userId - the user id.
   * @returns the plan id and the period anchor.
   */
  async subscriptionOf(userId) {
    const ledger = await this.#read();
    const stored = ledger.subscriptions[userId];
    if (stored === undefined) return { planId: DEFAULT_PLAN_ID, since: 0 };
    return { ...stored };
  }

  /**
   * Set a user's plan.
   *
   * Changing the plan restarts the period, because the included amount and the
   * credit both belong to the plan: keeping the old anchor would let a user
   * upgrade mid-period and immediately receive a second allowance for a period
   * they already partly used. Restarting is the conservative direction.
   * @param userId - the user id.
   * @param planId - the new plan.
   * @param options - `since` to override the anchor (tests, migrations).
   * @returns the new subscription state.
   */
  async setPlan(userId, planId, options = {}) {
    const cleanPlan = normalizePlanId(planId);
    const since = typeof options.since === 'number' ? options.since : Date.now();
    return await this.#mutate((ledger) => {
      const previous = ledger.subscriptions[userId];
      ledger.subscriptions[userId] = { planId: cleanPlan, since };
      this.#logger?.info(
        'set plan for %s to %s%s',
        userId,
        cleanPlan,
        previous === undefined ? '' : ` (was ${previous.planId})`,
      );
      return { ...ledger.subscriptions[userId] };
    });
  }

  /**
   * Record one entry.
   * @param fields - kind, amountMicros, and optional attribution.
   * @returns the stored entry.
   */
  async record(fields) {
    const entry = makeEntry({ ...fields, note: normalizeNote(fields.note) });
    return await this.#mutate((ledger) => {
      ledger.entries.push(entry);
      return entry;
    });
  }

  /**
   * Sum every entry for one user.
   *
   * Entries with no `userId` are operator-level and belong to nobody, so they are
   * skipped rather than pooled into a shared bucket.
   * @param userId - the user id.
   * @returns the balance in micro-dollars.
   */
  async balanceOf(userId) {
    const ledger = await this.#read();
    return sumFor(ledger.entries, userId);
  }

  /**
   * Usage charged to one user inside one period.
   *
   * Charges are negative, so the returned figure is positive: it is the amount
   * spent, which is what the included-allowance comparison needs.
   * @param userId - the user id.
   * @param periodKey - the period index from {@link periodKeyFor}.
   * @returns the amount charged in micro-dollars.
   */
  async spentInPeriod(userId, periodKey) {
    const ledger = await this.#read();
    let spent = 0;
    for (const entry of ledger.entries) {
      if (entry.userId !== userId) continue;
      if (entry.kind !== 'charge') continue;
      if (entry.periodKey !== periodKey) continue;
      spent += Math.abs(entry.amountMicros);
    }
    return spent;
  }

  /**
   * Whether a period's plan grant has already been recorded.
   *
   * The grant is idempotent by this check rather than by a stored cursor: if the
   * ledger says the period was granted, it is not granted again, whatever the
   * process restart did in between.
   * @param userId - the user id.
   * @param periodKey - the period index.
   * @returns true when a grant entry exists for that period.
   */
  async grantedInPeriod(userId, periodKey) {
    const ledger = await this.#read();
    return ledger.entries.some(
      (entry) => entry.userId === userId && entry.kind === 'grant' && entry.periodKey === periodKey,
    );
  }

  /**
   * A user's billing statement: plan, balance, and this period's figures.
   * @param userId - the user id.
   * @param now - the moment to evaluate at.
   * @returns the statement the console and the settings card render.
   */
  async statementOf(userId, now = Date.now()) {
    const ledger = await this.#read();
    const stored = ledger.subscriptions[userId] ?? { planId: DEFAULT_PLAN_ID, since: 0 };
    const plan = planFor(stored.planId);
    const periodKey = periodKeyFor(stored.since, now);
    let balance = 0;
    let spent = 0;
    for (const entry of ledger.entries) {
      if (entry.userId !== userId) continue;
      balance += entry.amountMicros;
      if (entry.kind === 'charge' && entry.periodKey === periodKey) spent += Math.abs(entry.amountMicros);
    }
    const included = plan.includedMicros;
    return {
      userId,
      planId: plan.id,
      planName: plan.name,
      balanceMicros: balance,
      periodKey,
      periodStartedAt: stored.since,
      spentMicros: spent,
      includedMicros: included,
      // What is left of the included amount. Clamped at zero: once past the line
      // the figure is no longer an allowance, and a negative one reads as a debt
      // that the balance already expresses.
      includedRemainingMicros: Math.max(0, included - spent),
      overageMicros: Math.max(0, spent - included),
    };
  }

  /**
   * Refuse a request when the user cannot pay for it.
   *
   * The threshold is zero, not "enough for this call": the cost of a call is not
   * known until it has been served, so requiring a balance that covers the worst
   * case would reject customers who have funds. A balance of exactly zero is
   * allowed through, because the next charge is what should push it negative and
   * the customer should see a real bill rather than a refusal at $0.00.
   * @param userId - the user id.
   * @returns true when the user may spend.
   */
  async maySpend(userId) {
    const balance = await this.balanceOf(userId);
    return balance >= 0;
  }

  /**
   * Grant a plan's periodic allowance if this period has not had it.
   *
   * Called before a charge, from the relay path, so no separate scheduler has to
   * exist. The check is a scan of the entries, which is linear in the ledger; that
   * is acceptable because the ledger is bounded by one file and the alternative is
   * a cursor that can disagree with the history it summarises.
   * @param userId - the user id.
   * @param now - the moment to evaluate at.
   * @returns the grant entry, or undefined when the period was already granted.
   */
  async ensurePeriodGrant(userId, now = Date.now()) {
    const stored = await this.subscriptionOf(userId);
    const plan = planFor(stored.planId);
    if (plan.creditMicros <= 0) return undefined;
    const periodKey = periodKeyFor(stored.since, now);
    if (await this.grantedInPeriod(userId, periodKey)) return undefined;
    return await this.record({
      kind: 'grant',
      amountMicros: plan.creditMicros,
      userId,
      periodKey,
      note: `${plan.name} monthly allowance`,
      at: now,
    });
  }
}

/**
 * Sum one user's entries in a prepared array.
 *
 * Split out so both `balanceOf` and `statementOf` fold the same way; two folds
 * that drift would make the card and the balance disagree.
 * @param entries - the ledger entries.
 * @param userId - the user id.
 * @returns the balance in micro-dollars.
 */
function sumFor(entries, userId) {
  let balance = 0;
  for (const entry of entries) {
    if (entry.userId !== userId) continue;
    balance += entry.amountMicros;
  }
  return balance;
}
