/**
 * Invitation codes: minting, redeeming, and the refusals that matter.
 *
 * The tests here are about the two ways an invitation system fails silently:
 * a code that keeps working after it should have stopped, and a code that stops
 * working before it should have. Both are invisible in normal operation and both
 * cost either money or a customer.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CODE_PREFIX,
  DEFAULT_INVITE_TTL_MS,
  InviteDirectory,
  InvitesError,
  hashCode,
  isCodeShaped,
  unusableReason,
} from '../src/invites.js';

const quietLogger = { error() {}, warn() {}, info() {}, debug() {} };

/** A directory in a throwaway location. */
async function withInvites(run) {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-invites-'));
  const invites = new InviteDirectory({ path: join(directory, 'invites.json'), logger: quietLogger });
  try {
    return await run(invites, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('a minted code has the documented shape and is returned once', async () => {
  await withInvites(async (invites) => {
    const { invite, code } = await invites.create({ label: 'alice' });
    assert.ok(isCodeShaped(code), `code ${code} does not match the documented shape`);
    assert.ok(code.startsWith(CODE_PREFIX));
    assert.equal(invite.label, 'alice');
    assert.equal(invite.uses, 0);
    assert.equal(invite.maxUses, 1);
    assert.equal(invite.usable, true);
    // The plaintext must not be recoverable from the listing.
    const listed = await invites.list();
    assert.equal(JSON.stringify(listed).includes(code), false);
  });
});

test('only a hash is stored on disk', async () => {
  await withInvites(async (invites, directory) => {
    const { code } = await invites.create();
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(directory, 'invites.json'), 'utf8');
    assert.equal(raw.includes(code), false);
    assert.ok(raw.includes(hashCode(code)));
  });
});

test('a code admits exactly one user by default', async () => {
  await withInvites(async (invites) => {
    const { code } = await invites.create();
    const first = await invites.redeem(code);
    assert.ok(first !== undefined);
    assert.equal(first.uses, 1);
    // The second attempt must fail: this is the whole point of single use.
    assert.equal(await invites.redeem(code), undefined);
  });
});

test('a multi-use code admits up to its limit and then stops', async () => {
  await withInvites(async (invites) => {
    const { code } = await invites.create({ maxUses: 3 });
    for (let index = 1; index <= 3; index += 1) {
      const redeemed = await invites.redeem(code);
      assert.ok(redeemed !== undefined, `use ${index} should have been admitted`);
      assert.equal(redeemed.uses, index);
    }
    assert.equal(await invites.redeem(code), undefined);
  });
});

test('an expired code is refused', async () => {
  await withInvites(async (invites) => {
    // One millisecond in the future, so the expiry is behind us on the next tick.
    const { code } = await invites.create({ expiresAt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await invites.redeem(code), undefined);
  });
});

test('a disabled code is refused, and re-enabling restores it', async () => {
  await withInvites(async (invites) => {
    const { invite, code } = await invites.create();
    await invites.setDisabled(invite.id, true);
    assert.equal(await invites.redeem(code), undefined);
    await invites.setDisabled(invite.id, false);
    assert.ok((await invites.redeem(code)) !== undefined);
  });
});

test('a refused attempt does not consume a use', async () => {
  await withInvites(async (invites) => {
    const { invite, code } = await invites.create({ maxUses: 2 });
    await invites.setDisabled(invite.id, true);
    // Three refusals while disabled.
    for (let index = 0; index < 3; index += 1) assert.equal(await invites.redeem(code), undefined);
    await invites.setDisabled(invite.id, false);
    // Both uses must still be available.
    assert.ok((await invites.redeem(code)) !== undefined);
    assert.ok((await invites.redeem(code)) !== undefined);
    assert.equal(await invites.redeem(code), undefined);
  });
});

test('an unknown or malformed code is refused without a distinction', async () => {
  await withInvites(async (invites) => {
    const { code } = await invites.create();
    // A well-shaped code that was never issued, a malformed string, and an empty
    // value must all look the same to the caller.
    const wrongShape = `${CODE_PREFIX}${'A'.repeat(22)}`;
    assert.equal(await invites.redeem(wrongShape), undefined);
    assert.equal(await invites.redeem('nonsense'), undefined);
    assert.equal(await invites.redeem(''), undefined);
    assert.equal(await invites.redeem(undefined), undefined);
    // …and the real code still works afterwards.
    assert.ok((await invites.redeem(code)) !== undefined);
  });
});

test('the default lifetime is a week', async () => {
  await withInvites(async (invites) => {
    const before = Date.now();
    const { invite } = await invites.create();
    const expected = before + DEFAULT_INVITE_TTL_MS;
    assert.ok(Math.abs(invite.expiresAt - expected) < 5000, 'default expiry is not one week out');
  });
});

test('a duration and an absolute epoch time are both accepted', async () => {
  await withInvites(async (invites) => {
    const oneHour = await invites.create({ expiresAt: 60 * 60 * 1000 });
    const before = Date.now();
    assert.ok(oneHour.invite.expiresAt >= before + 60 * 60 * 1000 - 5000);
    const absolute = before + 10 * 24 * 60 * 60 * 1000;
    const atTime = await invites.create({ expiresAt: absolute });
    assert.equal(atTime.invite.expiresAt, absolute);
  });
});

test('long durations are durations, not timestamps in 1970', async () => {
  // This is the bug that shipped once: a seven-day code is 604800000 ms, and a
  // one-day cutoff read it as an absolute time — so every week-long default was
  // minted already expired and registration failed for no visible reason.
  await withInvites(async (invites) => {
    for (const days of [1, 7, 30, 365]) {
      const before = Date.now();
      const { invite, code } = await invites.create({ expiresAt: days * 24 * 60 * 60 * 1000 });
      const expected = before + days * 24 * 60 * 60 * 1000;
      assert.ok(
        Math.abs(invite.expiresAt - expected) < 5000,
        `a ${days}-day code expired at ${invite.expiresAt}, expected about ${expected}`,
      );
      assert.equal(invite.usable, true, `a ${days}-day code must be usable on creation`);
      assert.ok((await invites.redeem(code)) !== undefined, `a ${days}-day code must redeem`);
    }
  });
});

test('use counts and labels are validated', async () => {
  await withInvites(async (invites) => {
    await assert.rejects(() => invites.create({ maxUses: 0 }), (error) => error.code === 'INVALID_MAX_USES');
    await assert.rejects(() => invites.create({ maxUses: 1.5 }), (error) => error.code === 'INVALID_MAX_USES');
    await assert.rejects(() => invites.create({ maxUses: 1001 }), (error) => error.code === 'INVALID_MAX_USES');
    await assert.rejects(() => invites.create({ label: 'bad\u0000label' }), (error) => error.code === 'INVALID_LABEL');
    await assert.rejects(() => invites.create({ label: 'x'.repeat(65) }), (error) => error.code === 'INVALID_LABEL');
  });
});

test('the unusable reason names which limit was hit, for the operator', async () => {
  await withInvites(async (invites) => {
    const { invite, code } = await invites.create();
    assert.equal(unusableReason({ ...invite, uses: 0, expiresAt: Date.now() + 10_000 }), undefined);
    assert.equal(unusableReason({ ...invite, disabled: true }), 'disabled');
    assert.equal(unusableReason({ ...invite, expiresAt: Date.now() - 1 }), 'expired');
    // `redeem` never tells the caller this; only the console sees the reason.
    await invites.redeem(code);
    const listed = await invites.list();
    const row = listed.find((candidate) => candidate.id === invite.id);
    assert.equal(row.reason, 'used');
    assert.equal(row.usable, false);
  });
});

test('codes survive a restart', async () => {
  await withInvites(async (invites, directory) => {
    const { code } = await invites.create({ maxUses: 2 });
    // A second instance over the same file is what a restart looks like.
    const reopened = new InviteDirectory({ path: join(directory, 'invites.json'), logger: quietLogger });
    const listed = await reopened.list();
    assert.equal(listed.length, 1);
    assert.ok((await reopened.redeem(code)) !== undefined);
  });
});

test('concurrent registrations cannot oversubscribe a code', async () => {
  await withInvites(async (invites) => {
    const { code } = await invites.create({ maxUses: 1 });
    // Only one of these may be admitted: the re-find inside the mutation is what
    // makes the last use a single winner.
    const attempts = await Promise.all([invites.redeem(code), invites.redeem(code), invites.redeem(code)]);
    assert.equal(attempts.filter((attempt) => attempt !== undefined).length, 1);
  });
});

test('a corrupt invite file refuses every code rather than admitting everyone', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ccsub-invites-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const path = join(directory, 'invites.json');
    await writeFile(path, 'not json at all', 'utf8');
    const invites = new InviteDirectory({ path, logger: quietLogger });
    // Fail closed: an unreadable file must not be treated as "no codes exist but
    // also nothing restricts you".
    assert.equal(await invites.redeem(`${CODE_PREFIX}${'A'.repeat(22)}`), undefined);
    await assert.rejects(
      () => invites.list(),
      (error) => error instanceof InvitesError && error.code === 'INVITES_CORRUPT',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('removing a code stops it working', async () => {
  await withInvites(async (invites) => {
    const { invite, code } = await invites.create({ maxUses: 5 });
    assert.equal(await invites.remove(invite.id), true);
    assert.equal(await invites.redeem(code), undefined);
    assert.equal(await invites.remove(invite.id), false);
  });
});
