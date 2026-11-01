/**
 * Billing: plans, the ledger, and the arithmetic that decides a charge.
 *
 * The tests worth having here are the ones a mistake would be invisible in
 * production: money that does not add up, an allowance granted twice, a call
 * priced at the wrong multiplier, and a balance that drifts because it was
 * stored rather than derived.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BillingError,
  BillingLedger,
  DEFAULT_PLAN_ID,
  MICROS_PER_USD,
  PLANS,
  PLAN_PERIOD_DAYS,
  formatMicros,
  isPlanId,
  normalizeAmount,
  normalizePlanId,
  periodKeyFor,
  planFor,
  priceCall,
  toMicros,
  toUsd,
} from '../src/billing.js';

const quietLogger = { error() {}, warn() {}, info() {}, debug() {} };

/** A ledger in a throwaway directory. */
async function withLedger(run) {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-billing-'));
  const ledger = new BillingLedger({ path: join(directory, 'billing.json'), logger: quietLogger });
  try {
    return await run(ledger, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// --- unit conversion -------------------------------------------------------

test('dollars convert to micro-dollars exactly, and back', () => {
  assert.equal(toMicros(1), MICROS_PER_USD);
  assert.equal(toMicros(0.000001), 1);
  assert.equal(toMicros(12.5), 12_500_000);
  // The reason for integers: this is 0.1 + 0.2 in float dollars.
  assert.equal(toMicros(0.1) + toMicros(0.2), toMicros(0.3));
  assert.equal(toUsd(12_500_000), 12.5);
});

test('rounding is half away from zero, so a charge is never under-billed', () => {
  // 0.0000005 USD is half a micro-dollar. Truncation would bill 0.
  assert.equal(toMicros(0.0000005), 1);
  assert.equal(toMicros(-0.0000005), -1);
});

test('non-finite amounts have no micro-dollar value', () => {
  assert.equal(toMicros(Number.NaN), undefined);
  assert.equal(toMicros(Number.POSITIVE_INFINITY), undefined);
  assert.equal(toMicros('1.00'), undefined);
});

test('small amounts keep four decimals so a first request does not read as zero', () => {
  assert.equal(formatMicros(0), '$0.0000');
  assert.equal(formatMicros(1_500), '$0.0015');
  assert.equal(formatMicros(2_500_000), '$2.50');
  assert.equal(formatMicros(-1_500), '-$0.0015');
});

// --- plan catalogue --------------------------------------------------------

test('the default plan exists and charges nothing', () => {
  assert.ok(isPlanId(DEFAULT_PLAN_ID));
  assert.equal(PLANS[DEFAULT_PLAN_ID].priceMicros, 0);
});

test('an unknown plan id cannot be assigned by an operator', () => {
  assert.throws(() => normalizePlanId('enterprise'), (error) => error instanceof BillingError && error.code === 'UNKNOWN_PLAN');
});

test('an unknown stored plan degrades to the default instead of throwing', () => {
  // A catalogue edit must not lock a user out of their own account.
  assert.equal(planFor('retired-plan').id, DEFAULT_PLAN_ID);
});

test('a paid plan grants more credit than it charges', () => {
  for (const plan of Object.values(PLANS)) {
    if (plan.priceMicros === 0) continue;
    assert.ok(
      plan.creditMicros >= plan.priceMicros,
      `${plan.id} charges ${plan.priceMicros} but grants only ${plan.creditMicros}`,
    );
  }
});

// --- pricing a call --------------------------------------------------------

test('a call inside the included amount is charged at list price', () => {
  const plan = PLANS.standard;
  const call = priceCall(1_000_000, 0, plan);
  assert.equal(call.chargedMicros, 1_000_000);
  assert.equal(call.overageMicros, 0);
});

test('a call past the included amount is charged the multiplier', () => {
  const plan = PLANS.standard;
  // The whole included amount is already spent, so this call is entirely overage.
  const call = priceCall(1_000_000, plan.includedMicros, plan);
  assert.equal(call.includedMicros, 0);
  assert.equal(call.overageMicros, Math.round(1_000_000 * plan.overageMultiplier));
});

test('a call straddling the boundary is split, not charged wholly at one rate', () => {
  const plan = PLANS.standard;
  const used = plan.includedMicros - 400_000;
  const call = priceCall(1_000_000, used, plan);
  // 400k inside, 600k over.
  assert.equal(call.includedMicros, 400_000);
  assert.equal(call.overageMicros, Math.round(600_000 * plan.overageMultiplier));
  assert.equal(call.chargedMicros, 400_000 + Math.round(600_000 * plan.overageMultiplier));
});

test('an unknown plan charges list price rather than failing the call', () => {
  const call = priceCall(500_000, 0, undefined);
  assert.equal(call.chargedMicros, 500_000);
});

// --- period arithmetic -----------------------------------------------------

test('periods advance on the plan anchor, not on the calendar', () => {
  const anchor = Date.UTC(2026, 0, 1);
  const span = PLAN_PERIOD_DAYS * 24 * 60 * 60 * 1000;
  assert.equal(periodKeyFor(anchor, anchor), 0);
  assert.equal(periodKeyFor(anchor, anchor + span - 1), 0);
  assert.equal(periodKeyFor(anchor, anchor + span), 1);
  assert.equal(periodKeyFor(anchor, anchor + 2 * span), 2);
});

test('a moment before the anchor belongs to the first period, not a negative one', () => {
  assert.equal(periodKeyFor(Date.UTC(2026, 0, 1), Date.UTC(2025, 0, 1)), 0);
});

// --- validation ------------------------------------------------------------

test('amounts must be non-zero integers', () => {
  assert.throws(() => normalizeAmount(0), (error) => error.code === 'INVALID_AMOUNT');
  assert.throws(() => normalizeAmount(1.5), (error) => error.code === 'INVALID_AMOUNT');
  assert.throws(() => normalizeAmount('10'), (error) => error.code === 'INVALID_AMOUNT');
  assert.equal(normalizeAmount(500), 500);
});

test('a positive amount is refused where only an offset makes sense', () => {
  assert.throws(() => normalizeAmount(-500), (error) => error.code === 'INVALID_AMOUNT');
  assert.equal(normalizeAmount(-500, { allowNegative: true }), -500);
});

// --- the ledger ------------------------------------------------------------

test('a missing ledger file is an empty ledger, not a failure to start', async () => {
  await withLedger(async (ledger) => {
    assert.deepEqual(await ledger.entries(), []);
    assert.equal(await ledger.balanceOf('u_1'), 0);
  });
});

test('entries survive a round trip through the file', async () => {
  await withLedger(async (ledger, directory) => {
    await ledger.record({ kind: 'topup', amountMicros: 5_000_000, userId: 'u_1', note: 'manual' });
    const raw = JSON.parse(await readFile(join(directory, 'billing.json'), 'utf8'));
    assert.equal(raw.entries.length, 1);
    assert.equal(raw.entries[0].amountMicros, 5_000_000);
    // A fresh instance must see the same balance: the file is the truth.
    const reopened = new BillingLedger({ path: join(directory, 'billing.json'), logger: quietLogger });
    assert.equal(await reopened.balanceOf('u_1'), 5_000_000);
  });
});

test('the balance is the sum of the entries, and a charge reduces it', async () => {
  await withLedger(async (ledger) => {
    await ledger.record({ kind: 'topup', amountMicros: 1_000_000, userId: 'u_1' });
    await ledger.record({ kind: 'charge', amountMicros: -250_000, userId: 'u_1', periodKey: 0 });
    assert.equal(await ledger.balanceOf('u_1'), 750_000);
  });
});

test('one user\'s entries do not move another user\'s balance', async () => {
  await withLedger(async (ledger) => {
    await ledger.record({ kind: 'topup', amountMicros: 1_000_000, userId: 'u_1' });
    await ledger.record({ kind: 'topup', amountMicros: 2_000_000, userId: 'u_2' });
    assert.equal(await ledger.balanceOf('u_1'), 1_000_000);
    assert.equal(await ledger.balanceOf('u_2'), 2_000_000);
  });
});

test('operator-level entries with no user belong to nobody', async () => {
  await withLedger(async (ledger) => {
    await ledger.record({ kind: 'topup', amountMicros: 1_000_000 });
    assert.equal(await ledger.balanceOf('u_1'), 0);
  });
});

test('a user with no stored subscription is on the default plan', async () => {
  await withLedger(async (ledger) => {
    const subscription = await ledger.subscriptionOf('u_1');
    assert.equal(subscription.planId, DEFAULT_PLAN_ID);
  });
});

test('setting a plan restarts the period', async () => {
  await withLedger(async (ledger) => {
    await ledger.setPlan('u_1', 'starter', { since: 1000 });
    assert.deepEqual(await ledger.subscriptionOf('u_1'), { planId: 'starter', since: 1000 });
  });
});

test('the monthly allowance is granted once per period, not once per call', async () => {
  await withLedger(async (ledger) => {
    const anchor = Date.UTC(2026, 0, 1);
    await ledger.setPlan('u_1', 'standard', { since: anchor });
    const first = await ledger.ensurePeriodGrant('u_1', anchor + 1000);
    assert.ok(first !== undefined);
    assert.equal(first.amountMicros, PLANS.standard.creditMicros);
    // A second call inside the same period grants nothing.
    const second = await ledger.ensurePeriodGrant('u_1', anchor + 2000);
    assert.equal(second, undefined);
    assert.equal(await ledger.balanceOf('u_1'), PLANS.standard.creditMicros);
  });
});

test('the allowance is granted again in the next period', async () => {
  await withLedger(async (ledger) => {
    const anchor = Date.UTC(2026, 0, 1);
    const span = PLAN_PERIOD_DAYS * 24 * 60 * 60 * 1000;
    await ledger.setPlan('u_1', 'starter', { since: anchor });
    await ledger.ensurePeriodGrant('u_1', anchor + 1000);
    const next = await ledger.ensurePeriodGrant('u_1', anchor + span);
    assert.ok(next !== undefined);
    assert.equal(next.periodKey, 1);
    assert.equal(await ledger.balanceOf('u_1'), PLANS.starter.creditMicros * 2);
  });
});

test('a free plan grants no allowance, so the ledger does not accrete empty entries', async () => {
  await withLedger(async (ledger) => {
    await ledger.setPlan('u_1', 'free');
    assert.equal(await ledger.ensurePeriodGrant('u_1'), undefined);
    assert.deepEqual(await ledger.entries(), []);
  });
});

test('spending is counted per period, so a new period starts clean', async () => {
  await withLedger(async (ledger) => {
    await ledger.record({ kind: 'charge', amountMicros: -300_000, userId: 'u_1', periodKey: 0 });
    await ledger.record({ kind: 'charge', amountMicros: -100_000, userId: 'u_1', periodKey: 1 });
    assert.equal(await ledger.spentInPeriod('u_1', 0), 300_000);
    assert.equal(await ledger.spentInPeriod('u_1', 1), 100_000);
  });
});

test('a statement reports the included allowance left and the overage', async () => {
  await withLedger(async (ledger) => {
    const anchor = Date.UTC(2026, 0, 1);
    await ledger.setPlan('u_1', 'standard', { since: anchor });
    await ledger.ensurePeriodGrant('u_1', anchor + 1000);
    // Spend past half the included amount.
    const half = Math.round(PLANS.standard.includedMicros / 2);
    await ledger.record({ kind: 'charge', amountMicros: -half, userId: 'u_1', periodKey: 0 });
    const statement = await ledger.statementOf('u_1', anchor + 2000);
    assert.equal(statement.planId, 'standard');
    assert.equal(statement.spentMicros, half);
    assert.equal(statement.includedRemainingMicros, PLANS.standard.includedMicros - half);
    assert.equal(statement.overageMicros, 0);
  });
});

test('a negative balance stops spending, and zero does not', async () => {
  await withLedger(async (ledger) => {
    // Zero passes: the customer should see a real bill rather than a refusal.
    assert.equal(await ledger.maySpend('u_1'), true);
    await ledger.record({ kind: 'charge', amountMicros: -1000, userId: 'u_1', periodKey: 0 });
    assert.equal(await ledger.maySpend('u_1'), false);
    await ledger.record({ kind: 'topup', amountMicros: 1000, userId: 'u_1' });
    assert.equal(await ledger.maySpend('u_1'), true);
  });
});

test('a corrupt ledger refuses loudly instead of reading as empty', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-billing-'));
  try {
    const path = join(directory, 'billing.json');
    await writeFile(path, '{ this is not json', 'utf8');
    const ledger = new BillingLedger({ path, logger: quietLogger });
    // Reading as empty would silently forgive every balance on the deployment.
    await assert.rejects(
      () => ledger.balanceOf('u_1'),
      (error) => error instanceof BillingError && error.code === 'BILLING_CORRUPT',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent charges do not lose each other', async () => {
  await withLedger(async (ledger) => {
    // The mutation chain must serialize: ten parallel writes to one file would
    // otherwise rename over each other and keep only the last snapshot.
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        ledger.record({ kind: 'charge', amountMicros: -(index + 1), userId: 'u_1', periodKey: 0 }),
      ),
    );
    assert.equal(await ledger.balanceOf('u_1'), -(1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10));
  });
});
