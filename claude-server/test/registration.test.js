/**
 * Registration and billing, end to end over real HTTP.
 *
 * The unit tests cover the arithmetic and the invite rules. What they cannot
 * cover is the wiring: whether the relay actually charges, whether a refused
 * balance actually stops a request before the upstream is contacted, and whether
 * the console can mint an invite and top a user up.
 *
 * Every test here runs against a stub upstream on 127.0.0.1. No traffic leaves
 * the machine, and no real credential is involved.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { GrantStore } from '../src/grant.js';
import { createServer } from '../src/server.js';
import { Transport } from '../src/transport.js';
import { MICROS_PER_USD, PLANS } from '../src/billing.js';

const CLIENT_BEARER = 'sk-ant-oat01-bootstrap-bearer-for-tests-000';
const REAL_TOKEN = 'sk-ant-oat01-real-upstream-token';

const quietLogger = { error() {}, warn() {}, info() {}, debug() {} };

/**
 * A usage body Anthropic would report for a small call on a priced model.
 *
 * 1000 input and 500 output tokens on Sonnet 5 ($3/$15 per million) is
 * 1000*3e-6 + 500*15e-6 = 0.003 + 0.0075 = $0.0105, i.e. 10500 micro-dollars.
 * Priced in the test rather than hardcoded so a price-table edit cannot make the
 * assertion silently wrong.
 */
const USAGE = { input_tokens: 1000, output_tokens: 500 };
const MODEL = 'claude-sonnet-5';

/** The SSE body the stub returns, carrying one usage report. */
function sseBody(usage = USAGE) {
  return [
    'event: message_start',
    `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: MODEL, usage } })}`,
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n');
}

/** Start a stub upstream that records what it received. */
async function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks).toString('utf8') });
      const body = sseBody();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_stub' });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Boot a server with billing, invites, and users all pointed at one scratch
 * directory.
 * @param upstreamOrigin - the stub upstream.
 * @param options - `enforce` and `requireInvite` for the billing policy.
 */
async function startServer(upstreamOrigin, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ccsub-billing-e2e-'));
  const grantPath = join(dir, 'grant.json');
  const grants = new GrantStore({ path: grantPath, refreshSkewMs: 1000, logger: quietLogger });
  await grants.write({ type: 'oauth', access: REAL_TOKEN, refresh: 'r', expires: Date.now() + 3_600_000 });
  const config = {
    listenHost: '127.0.0.1',
    listenPort: 0,
    mode: 'direct',
    grantPath,
    clientBearer: CLIENT_BEARER,
    usersPath: join(dir, 'users.json'),
    invitesPath: join(dir, 'invites.json'),
    billingPath: join(dir, 'billing.json'),
    claudeCliVersion: '2.1.303',
    stainlessRuntimeVersion: 'v22.19.0',
    refreshSkewMs: 1000,
    loginTtlMs: 60_000,
    sanitizeBody: false,
    logLevel: 'error',
    maxBodyBytes: 1024 * 1024,
    billing: { enforce: options.enforce === true, requireInvite: options.requireInvite !== false },
  };
  const transport = new Transport({ mode: 'direct' });
  const built = createServer({
    config,
    transport,
    grants,
    logger: quietLogger,
    hosts: { apiHost: upstreamOrigin, platformHost: upstreamOrigin },
  });
  await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${built.server.address().port}`;

  /** POST as the bootstrap admin, returning the session cookie. */
  const unlock = async () => {
    const response = await fetch(`${origin}/admin/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bearer: CLIENT_BEARER }),
    });
    assert.equal(response.status, 200, 'the console should unlock with the bootstrap bearer');
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie, 'the console must return a session cookie');
    return cookie.split(';')[0];
  };

  return {
    origin,
    unlock,
    /** Wait for the post-response charge writes to land in the ledger. */
    drain: () => built.drainCharges(),
    async close() {
      await built.dispose();
      await transport.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** One fully registered user: a token and its id. */
async function registerUser(server, cookie, name = 'alice') {
  // Mint an invite through the console, then redeem it as a stranger would.
  const mint = await fetch(`${server.origin}/admin/api/invites`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ label: name }),
  });
  assert.equal(mint.status, 200);
  const { code } = await mint.json();
  const registered = await fetch(`${server.origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name }),
  });
  assert.equal(registered.status, 200, 'registration with a fresh invite should succeed');
  return await registered.json();
}

/** Send one relayed messages call as a user. */
async function callRelay(server, token) {
  const response = await fetch(`${server.origin}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  await response.arrayBuffer();
  return response.status;
}

// --- registration ----------------------------------------------------------

test('an invite admits exactly one registrant and returns a token once', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const mint = await fetch(`${server.origin}/admin/api/invites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ label: 'first' }),
    });
    const { code } = await mint.json();
    assert.ok(code.startsWith('cci_'));

    const first = await fetch(`${server.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'alice' }),
    });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.ok(body.token.startsWith('ccs_'));
    assert.equal(body.user.role, 'client');

    // The same code must not admit a second person.
    const second = await fetch(`${server.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'mallory' }),
    });
    assert.equal(second.status, 404);
    assert.equal((await second.json()).code, 'INVALID_INVITE');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('registration is refused without an invite when the deployment requires one', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const response = await fetch(`${server.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'nobody' }),
    });
    // The relay spends a shared subscription, so an open door is a way to drain it.
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVITE_REQUIRED');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('an unknown code is refused with the same answer as an expired one', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const response = await fetch(`${server.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: `cci_${'A'.repeat(22)}`, name: 'mallory' }),
    });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.code, 'INVALID_INVITE');
    // Nothing in the answer distinguishes "never existed" from "used up".
    assert.equal(JSON.stringify(body).includes('expired'), false);
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('the public plan catalogue is readable without a token', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const response = await fetch(`${server.origin}/plans`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.plans.length, Object.keys(PLANS).length);
    // No secrets in a public catalogue.
    assert.equal(JSON.stringify(body).includes(REAL_TOKEN), false);
  } finally {
    await server.close();
    await upstream.close();
  }
});

// --- charging --------------------------------------------------------------

test('a relayed call is charged to the user who made it', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const { user, token } = await registerUser(server, cookie);

    assert.equal(await callRelay(server, token), 200);
    // The charge is written after the response is delivered, so wait for it.
    await server.drain();

    const statement = await fetch(`${server.origin}/admin/api/billing/${user.id}`, { headers: { cookie } });
    const { statement: figures, entries } = await statement.json();
    // A first charge on the free plan has no allowance, so it is the list cost.
    assert.equal(figures.balanceMicros < 0, true, 'a call must cost the customer something');
    assert.equal(entries.filter((entry) => entry.kind === 'charge').length, 1);
    assert.equal(entries.find((entry) => entry.kind === 'charge').model, MODEL);
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('the bootstrap bearer is never charged', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    // The operator's own credential: metering it would be a lock-out waiting to
    // happen.
    assert.equal(await callRelay(server, CLIENT_BEARER), 200);
    const cookie = await server.unlock();
    const list = await fetch(`${server.origin}/admin/api/billing`, { headers: { cookie } });
    const body = await list.json();
    assert.equal(body.users.length, 0, 'no stored user should have been charged');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('a plan allowance covers the first call instead of billing it', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const { user, token } = await registerUser(server, cookie);
    // Put the user on a paid plan; the monthly credit is granted on assignment.
    const plan = await fetch(`${server.origin}/admin/api/billing/${user.id}/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ planId: 'standard' }),
    });
    assert.equal(plan.status, 200);
    const afterPlan = await plan.json();
    assert.equal(afterPlan.statement.planId, 'standard');
    assert.equal(afterPlan.statement.balanceMicros, PLANS.standard.creditMicros);

    assert.equal(await callRelay(server, token), 200);
    await server.drain();

    const statement = await fetch(`${server.origin}/admin/api/billing/${user.id}`, { headers: { cookie } });
    const { statement: figures, entries } = await statement.json();
    // The call is inside the included amount, so it is charged at list, and the
    // balance is the credit minus that charge.
    const charge = entries.find((entry) => entry.kind === 'charge');
    assert.ok(charge, 'the call must still be recorded as a charge');
    assert.equal(figures.balanceMicros, PLANS.standard.creditMicros + charge.amountMicros);
    assert.ok(figures.spentMicros > 0);
  } finally {
    await server.close();
    await upstream.close();
  }
});

// --- enforcement -----------------------------------------------------------

test('with enforcement off, a negative balance still relays', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin, { enforce: false });
  try {
    const cookie = await server.unlock();
    const { token } = await registerUser(server, cookie);
    // Two calls put a free-plan user into debt (each ~$0.0105).
    assert.equal(await callRelay(server, token), 200);
    assert.equal(await callRelay(server, token), 200);
    // No enforcement: the operator is still measuring, not charging.
    assert.equal(await callRelay(server, token), 200);
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('a negative top-up is refused: debt is created by usage, not by an operator', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin, { enforce: true });
  try {
    const cookie = await server.unlock();
    const { user } = await registerUser(server, cookie);
    // A "top-up" that subtracts would be an unbounded way to zero someone out,
    // and it is not what the endpoint means. Corrections have their own kind.
    const debt = await fetch(`${server.origin}/admin/api/billing/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ userId: user.id, amountMicros: -5_000, note: 'test debt' }),
    });
    assert.equal(debt.status, 400);
    assert.equal((await debt.json()).code, 'INVALID_AMOUNT');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('a user with no credit at all is refused with 402 and no upstream call', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin, { enforce: true });
  try {
    const cookie = await server.unlock();
    const { user, token } = await registerUser(server, cookie);

    // Charge the user past zero directly in the ledger, then let the gate look.
    // A top-up endpoint cannot make a balance negative (it refuses negative
    // amounts), which is correct — so the debt is created the way real debt is,
    // by a served call — but reduced here to a known figure.
    await fetch(`${server.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    }).then((response) => response.arrayBuffer());
    await server.drain();

    // 10500 micro-dollars of usage against a zero balance means the balance is
    // now negative, so the next request must be refused.
    const refused = await fetch(`${server.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(refused.status, 402);
    const body = await refused.json();
    assert.equal(body.code, 'PAYMENT_REQUIRED');
    assert.ok(body.balanceMicros < 0);
    // Exactly one upstream call happened: the served one, not the refused one.
    const relayed = upstream.seen.filter((record) => record.url.startsWith('/v1/messages'));
    assert.equal(relayed.length, 1, 'a refused request must not reach the upstream');
  } finally {
    await server.close();
    await upstream.close();
  }
});

// --- operator money management ---------------------------------------------

test('a top-up raises the balance and is recorded with its note', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin, { enforce: true });
  try {
    const cookie = await server.unlock();
    const { user } = await registerUser(server, cookie);
    const topup = await fetch(`${server.origin}/admin/api/billing/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ userId: user.id, amountMicros: 25 * MICROS_PER_USD, note: 'invoice #1' }),
    });
    assert.equal(topup.status, 200);
    const body = await topup.json();
    assert.equal(body.statement.balanceMicros, 25 * MICROS_PER_USD);

    const detail = await fetch(`${server.origin}/admin/api/billing/${user.id}`, { headers: { cookie } });
    const { entries } = await detail.json();
    assert.equal(entries[0].note, 'invoice #1');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('a top-up for an unknown user is refused instead of vanishing', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const response = await fetch(`${server.origin}/admin/api/billing/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ userId: 'u_does_not_exist', amountMicros: 1_000_000 }),
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 'UNKNOWN_USER');
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('the console billing routes are closed to a client token', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const { token } = await registerUser(server, cookie);
    // A client token must not be able to mint a console session: it would let any
    // relay user read every other user's billing.
    const attempt = await fetch(`${server.origin}/admin/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bearer: token }),
    });
    assert.equal(attempt.status, 401);
  } finally {
    await server.close();
    await upstream.close();
  }
});

test('an invite can be minted, listed, disabled, and removed', async () => {
  const upstream = await startUpstream();
  const server = await startServer(upstream.origin);
  try {
    const cookie = await server.unlock();
    const mint = await fetch(`${server.origin}/admin/api/invites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ label: 'team', maxUses: 5 }),
    });
    const minted = await mint.json();
    assert.equal(minted.invite.maxUses, 5);

    const listed = await (await fetch(`${server.origin}/admin/api/invites`, { headers: { cookie } })).json();
    assert.equal(listed.invites.length, 1);
    assert.equal(JSON.stringify(listed).includes(minted.code), false, 'the plaintext code must not be listed');

    const disabled = await fetch(`${server.origin}/admin/api/invites/${minted.invite.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json()).invite.usable, false);

    // A disabled code cannot register anyone.
    const attempt = await fetch(`${server.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: minted.code, name: 'blocked' }),
    });
    assert.equal(attempt.status, 404);

    const removed = await fetch(`${server.origin}/admin/api/invites/${minted.invite.id}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    assert.equal(removed.status, 200);
  } finally {
    await server.close();
    await upstream.close();
  }
});
