# claude-server

Holds one Claude Pro/Max subscription grant and answers requests on behalf of
local DSH clients, each presenting its own token.

## Why it exists

A subscription token can only be refreshed in one place. Anthropic rotates the
refresh token on every refresh, so two processes refreshing the same grant
invalidate each other — whichever writes last wins, and the other is locked out.
This server is the single owner: it signs in once, refreshes on its own, and
never hands the token out. Clients present a bearer instead.

Two consequences worth knowing:

- The token never travels to the other machines, so a compromised client costs
  quota rather than the credential.
- The egress address is the server's, so every request presents the same source
  regardless of where the client runs.

## Users

Every caller presents a token this server issued. There are two roles:

| Role | Relay | Console |
|---|---|---|
| `client` | yes | no |
| `admin` | yes | yes — can manage users and replace the Claude grant |

Issue and revoke tokens on the **Users** page of the console (`/admin/users`).
A new token is shown **once**, immediately after creation, and cannot be
recovered later: only `sha256(token)` is stored, so the file can check a token
but never reproduce one. Lost a token? Remove the user and issue a new one.

`CLIENT_BEARER` from the environment still works and is shown in the console as
the immutable **Legacy bearer** row. It is the admin bootstrap — it cannot be
disabled, renamed, or removed without editing the environment — which is why the
server still refuses to start without it.

Users live in `users.json`, mode `0600`, written by atomic rename on the same
volume as the grant. A missing file means "no users yet"; a corrupt one stops
stored users from authenticating but leaves the legacy bearer working, so a bad
user file cannot lock the operator out of the relay.

## Registration

New users arrive through `POST /register`, which redeems an **invitation code**
and issues a token:

```bash
# Mint a code on the console's Billing page (or over the API):
curl -sX POST http://127.0.0.1:4710/admin/api/invites \
  -H "cookie: $CONSOLE_COOKIE" -H 'content-type: application/json' \
  -d '{"label":"alice","maxUses":1,"expiresAt":604800000}'
# -> {"code":"cci_…", ...}   shown once; only its hash is stored

# Redeem it, as the new user would:
curl -sX POST http://127.0.0.1:4710/register \
  -H 'content-type: application/json' \
  -d '{"code":"cci_…","name":"alice"}'
# -> {"user":{…},"token":"ccs_…"}   shown once; only its hash is stored
```

Two limits, enforced independently: `maxUses` bounds how many people one code
admits, and `expiresAt` bounds how long the operator honours it. A code past
either limit is refused, and every refusal looks identical — expired, exhausted,
disabled, and never-existed all answer `404 INVALID_INVITE`, so the endpoint
cannot be used to inventory the operator's codes.

A rejected attempt does not consume a use. A corrupt `invites.json` fails
closed: every code is refused rather than every code being accepted.

Registration is closed by default (`BILLING_REQUIRE_INVITE=1`). A deployment that
drops the requirement admits callers without a code — acceptable on a private
network, and a way to drain a shared subscription anywhere else.

`GET /plans` is public: a sign-up page needs the catalogue before any token
exists, and it contains no secrets.

## Billing

Two accounting systems, deliberately separate:

- **`usage.js`** measures what the traffic was *worth* — tokens in, tokens out,
  API-equivalent dollars. The cache diagnostics and account routing read it, and
  neither should change behaviour because a customer is behind on payment.
- **`billing.js`** answers what a customer *owes and has paid*. Keeping them apart
  means a billing bug cannot corrupt usage history, and a usage change cannot
  silently alter an invoice.

### Money is integer micro-dollars

Every amount is an integer number of `1e-6` USD. Float dollars accumulate error
once thousands of small per-request charges are added, and a balance that drifts
by fractions of a cent cannot be reconciled. Rounding is symmetric — half away
from zero — because `Math.round` rounds a half toward `+Infinity`, which would
make a `-0.5` charge bill as `0` while `+0.5` bills as `1`.

### The balance is derived, never stored

`billing.json` holds **entries**, and a balance is their sum. Storing the balance
and mutating it would lose the audit trail the first time two writes raced.
Corrections are new offsetting entries, never edits.

The ledger is append-only and the file is written by atomic rename, so a crash
mid-write cannot leave a balance disagreeing with its history.

### Plans: allowance plus overage

| Plan | Price | Monthly credit | Included | Overage |
|---|---|---|---|---|
| `free` | $0 | — | — | 1.0x |
| `starter` | $10 | $12 | $10 | 1.4x |
| `standard` | $30 | $38 | $30 | 1.3x |
| `pro` | $100 | $135 | $100 | 1.2x |

A call inside the included amount is charged at list price. Past it, the overage
multiplier applies. A call that **straddles** the boundary is split rather than
charged wholly at one rate — otherwise crossing by one token would be a cliff, and
a large final call would escape the multiplier entirely.

The monthly credit is granted once per 30-day period, lazily: the first request of
a period issues it, and a scan of the ledger makes that idempotent, so no cursor
can disagree with the history it summarises.

### Enforcement is off by default

`BILLING_ENFORCE=0` records charges without refusing anything. This matters: the
server was an unmetered relay before it billed anything, and turning enforcement on
silently would strand every existing token at a zero balance.

With `BILLING_ENFORCE=1`, a negative balance is refused **before** the request
reaches the subscription, with `402 PAYMENT_REQUIRED`. A balance of exactly zero is
still allowed — the cost of a call is not known until it has been served, so
requiring a worst-case balance would reject customers who have funds, and a
customer should see a real bill rather than a refusal at `$0.00`.

The bootstrap bearer is never charged and never gated: it is the operator's own
credential, and metering it would be a lock-out waiting to happen.

### What is not billed

A model the price table does not know contributes **no** figure rather than zero:
a zero would silently understate a bill, while an absent figure is honest. The
console names those models instead. A call that reported no usage at all — a
broken or empty stream — is likewise not charged.

### Charging happens after the response

The cost is only known from what the upstream reported, so a charge is written
after the response has been delivered, and not awaited by the caller. It is still
tracked: `dispose()` waits for in-flight charges so a shutdown cannot drop one for
a call the customer was already served.

### No payment gateway

Adding funds is a manual operator act on the Billing page — a ledger entry with a
note, nothing more. There is no card processing, no webhook, and no invoice
generation. A wallet that can go negative is reachable only through usage, because
the top-up endpoint refuses negative amounts.

## Egress

### One egress, chosen by a human

This deployment has exactly one egress path. `PROXY_URL` is where it starts, and
the console's **Proxies** page owns it afterwards — switching takes effect on the
next request, with no restart.

It is deliberately **not** a per-account selector. Routing each subscription
through a different exit address is the pattern an abuse system reads as one
person operating many accounts, and building it would be building the thing that
gets accounts terminated. One deployment, one egress.

### Candidates and evidence

A URL in a config file is a claim. Whether it forwards traffic is a fact that
changes without anyone editing the file: the node goes down, the credentials
expire, the provider rotates an address. So each candidate is *checked*, and the
check is stored with its timestamp — a `true` from twenty minutes ago is visibly
older than a `true` from five seconds ago.

A check makes a real `HEAD` to the API host **through** the candidate:

- **No credential is attached.** A health check must never be able to test whether
  a token works, or it becomes a quota-spending probe.
- **Any HTTP answer counts as reachable.** `403`, `404`, `400` all prove the
  request traversed the proxy and reached Anthropic. Only a transport-level
  failure — refused connection, TLS error, timeout, a proxy that rejects the
  `CONNECT` — means the path is broken. Judging by status code would report a
  perfectly good proxy as dead because the endpoint answers `404` to `HEAD`.

### Failover, but not rotation

Losing the live proxy is an outage, so the pool promotes a healthy candidate
automatically once the live one has failed **three times in a row**. What it will
not do is rotate between working proxies on a timer: that would change the
observed egress for no operational reason.

Promotion is strict on purpose — the candidate must be enabled, must not be
backing off, and its **most recent** check must have succeeded. Moving onto
another known-bad egress would just move the outage.

Failed candidates back off exponentially (30s doubling to 15 minutes), so a dead
node is retried on a widening interval instead of on every tick.

### State survives a restart

The live selection is persisted beside the grant. Whatever egress was live when
the process stopped is live when it starts — a restart must never silently change
the address the subscription presents. Removing or disabling the live candidate
falls back to `direct` rather than choosing another, because an egress change
nobody asked for is worse than an obvious stop.

## Routing and cost

### Which subscription serves a request

A token either pins an account or follows the pool:

| Token's `accountId` | Behaviour |
|---|---|
| `null` / absent | Pinned to the **default** account (`GRANT_PATH`). The bootstrap bearer is always this. |
| a concrete id | Pinned to that account. |
| `"auto"` | **Routed per conversation**: the roomiest signed-in account serves it. |

Routing is by **conversation, not by request**. The first turn of a conversation
picks an account; every later turn stays on it. This is not an optimisation, it
is the cost model: prompt cache is per credential, so a conversation that hops
accounts pays a full cache write (1.25x input) on every turn instead of a cache
read (0.1x) — roughly twelve times the cost.

A conversation is identified from the parts of the request body that stay fixed
for its life: `system`, `tools`, and `messages[0]`. Later turns append to
`messages`, so keying on the first message is what makes every turn of one
conversation produce the same key. Two conversations with identical system
prompt, tools, and opening message are indistinguishable — and share a cache
anyway, so treating them as one costs nothing.

### Choosing the account

The **five-hour window** decides, not the weekly one: it is what interrupts a
conversation mid-flight. The account with the most remaining five-hour headroom
wins; ties go to the window that resets soonest, because its room is about to be
replenished.

An account is marked exhausted when upstream answers `429`, and its conversation
binding is dropped so the next turn can move. The mark expires when the window
resets. Usage probes are cached for a minute and never block a request.

### API-equivalent cost

`GET /admin/api/usage` reports totals per model, **per user**, and **per
account**, with a dollar figure. The figure is the API-equivalent value — what
those tokens would have cost on pay-as-you-go pricing. This server runs on a
subscription, so nothing is billed per token; the number exists to compare one
user or account against another.

Cache traffic is priced as multiples of the model's input rate: cache read at
`0.1x`, a 5-minute cache write at `1.25x`. Prices live in
`src/pricing.js`; neither `/v1/models` nor pi-ai publishes them, so that table is
the single place to update when a rate changes. A model the table does not know
contributes no dollar figure and is named in `unpricedModels` rather than being
silently counted as zero.

## Accounts

One process can serve more than one Claude subscription. Each **account** is a
separate grant with its own sign-in, its own token refresh, and its own quota.

Switch nothing to upgrade: the account that owns `GRANT_PATH` is the **default**
account, so an existing deployment keeps serving its grant with no data
movement, and every token issued earlier keeps working — a token with no
`accountId` is bound to that default account.

Create, sign in, rename, and remove accounts on the **Accounts** page of the
console (`/admin/accounts`). A new account starts signed out; sign in from its
row. Each account's grant lives in its own file, and a refresh of one account
never touches another.

Bind a token to an account when you create it (Users page → **Account**), or
change it later. A token only ever spends the account it is bound to:

| Situation | Relay result |
|---|---|
| token bound to a signed-in account | `200`, upstream sees that account's access token |
| token bound to a signed-out account | `401 NOT_SIGNED_IN` — it never borrows another account's grant |
| token bound to a disabled or removed account | `403 ACCOUNT_DISABLED` / `403 UNKNOWN_ACCOUNT` |
| token whose account was removed | `403`, before anything reaches upstream |

Refusing rather than falling back is deliberate: silently spending a different
subscription would drain a quota nobody was watching.

The default account cannot be renamed or removed — it *is* `GRANT_PATH` — and
removing another account deletes its stored grant, so its users stop working
until they are moved to another account.

Accounts live in `accounts.json`, mode `0600`, beside the grant; extra grants go
in an `accounts/` directory next to it. Both are only created when you add the
first account, so an upgraded deployment gains no new files until it needs them.

## Install and run

```bash
cp .env.local.example .env.local
# fill in CLIENT_BEARER (openssl rand -base64 36)
docker compose --env-file .env.local up -d --build
```

Two shapes, chosen by the env file:

| Env file | Mode | Egress |
|---|---|---|
| `.env.local.example` | `proxy` | through `claude-gate:9077` on `claude-stealth` |
| `.env.server.example` | `direct` | the host's own address |

`proxy` mode refuses to start without a usable proxy URL; there is no silent
direct fallback, because that would make the observable egress depend on whether
the proxy happened to be reachable.

## Sign in (authorization-code mode)

Nothing listens on the redirect URI. The flow is:

1. `POST /login/start` → `{ id, url }`
2. Open `url` in any browser on any machine, authorize
3. The browser lands on `http://localhost:53692/callback?code=…` — the page will
   not load, which is expected. Copy the address bar, or just the `code` value.
4. `POST /login/complete { id, code }` where `code` is either the full redirect
   URL, `code#state`, or a bare code

All three shapes are accepted; the official CLI requires the `code#state` form.
The PKCE verifier doubles as the OAuth `state`, so a code from another attempt is
rejected.

Every `/login/*` route requires an **admin** token, and the console's own
sign-in page uses the same flow through a session. An unauthenticated login
endpoint would let anyone on the network bind their own account to this server,
and a plain `client` token must not be enough either: minting a grant is an
administrative act.

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /healthz` | none | Liveness and whether a grant exists |
| `GET /status` | admin | Mode, sign-in state, expiry |
| `POST /login/start` | admin | Begin an attempt; returns the authorize URL |
| `POST /login/complete` | admin | Exchange a pasted code for a grant |
| `POST /login/cancel` | admin | Discard a pending attempt |
| `POST /register` | **none** | Redeem an invitation code and receive a token |
| `GET /plans` | none | The plan catalogue; no secrets in it |
| everything else | any live user | Relayed to Anthropic, and charged to that user |

`/healthz` is deliberately unauthenticated and reports nothing sensitive — no
tokens, no paths, no account list. It answers `503` when the deployment cannot
serve: no grant, a grant past its expiry, or a credential the upstream has refused
twice running. It used to answer `200` whenever a grant *file* existed, which
reported a revoked credential as healthy for as long as the file stayed on disk.

### Console

The console is a browser surface, so it cannot use a bearer header on a
top-level navigation. It has its own session instead: the operator pastes an
admin token into the unlock form, the server verifies it once, and replies with
an HttpOnly, `SameSite=Strict`, `Path=/admin` cookie. The token never appears
in a URL, a redirect, or a log line.

Pages (all redirect to unlock without a session):

| Page | Contents |
|---|---|
| `/admin` | Unlock form, or a redirect to the overview |
| `/admin/overview` | Sign-in state, quota windows, user count, relayed calls |
| `/admin/accounts` | The subscriptions this server serves; per-account sign-in (old `/admin/account` redirects here) |
| `/admin/users` | Add, disable, and remove users |
| `/admin/usage` | Token accounting for relayed traffic |
| `/admin/proxies` | The live egress, the candidates, and when each was last checked |
| `/admin/billing` | Balances, plans, top-ups, and invitation codes |
| `/admin/models` | The model catalog this subscription can call |

JSON API behind the session (all under `/admin/api/`, all `401` JSON when the
session is absent):

| Route | Purpose |
|---|---|
| `POST /admin/api/session` | Unlock; admin tokens only |
| `POST /admin/api/logout` | End the session |
| `GET /admin/api/status` | Mode, sign-in state, expiry, CLI version |
| `GET /admin/api/quota` | Quota windows (cached for 5 minutes) |
| `GET /admin/api/models` | Model catalog |
| `GET /admin/api/usage` | Token accounting |
| `GET /admin/api/proxies` | Live egress and the candidate list |
| `POST /admin/api/proxies` | Add a candidate |
| `POST /admin/api/proxies/live` | Select the live egress (`null` = direct) |
| `POST /admin/api/proxies/check` | Check candidates through the network |
| `PATCH/DELETE /admin/api/proxies/:name` | Enable, disable, or remove a candidate |
| `GET /admin/api/users` | List users (never includes tokens or hashes) |
| `POST /admin/api/users` | Create a user (`name`, `role`, optional `accountId`); the only place a token is revealed |
| `PATCH /admin/api/users/<id>` | Rename, disable, or change the role |
| `DELETE /admin/api/users/<id>` | Remove a user |
| `GET /admin/api/accounts` | List accounts with their sign-in state |
| `POST /admin/api/accounts` | Create an account (starts signed out) |
| `PATCH /admin/api/accounts/<id>` | Rename or disable an account |
| `DELETE /admin/api/accounts/<id>` | Remove an account and its stored grant |
| `POST /admin/api/login/start` | Begin a Claude sign-in (optional `accountId`) |
| `POST /admin/api/login/complete` | Exchange a pasted code |
| `POST /admin/api/login/cancel` | Discard a pending attempt |

The console's pages load no external asset: styles and script are inline, and
the response carries `default-src 'none'` with `frame-ancestors 'none'`.

## What it changes on the wire

The client's bearer is replaced with the real access token, and the Claude Code
identity is rebuilt (`claude-cli/…` User-Agent, `x-app: cli`, the two OAuth
betas, `x-stainless-*`). The rebuild is idempotent, so a client that already did
it is unaffected — that redundancy is intentional, since either side may be
updated independently.

The request body is relayed untouched except for one case: identity strings in
the `system` array (`DeepSeek Harness`) are replaced with neutral wording when a
client did not already do it. The `messages` array is never rewritten — a user
may legitimately be discussing those words — and filesystem paths are preserved,
because a workspace path is functional input.

Responses are relayed byte for byte, including `content-encoding` and
`content-length`. This is why the transport uses `undici.request` rather than
`fetch`: `fetch` decodes the body and drops the encoding header, which would hand
clients a header set a direct connection never produces.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CLIENT_BEARER` | *required* | The bearer clients present. ≥24 chars; the server refuses to start without it |
| `UPSTREAM_MODE` | `proxy` | `proxy` or `direct` |
| `PROXY_URL` | — | Required in `proxy` mode |
| `LISTEN_PORT` | `4710` | |
| `GRANT_PATH` | `/data/grant.json` | Written 0600 via atomic rename |
| `USERS_PATH` | `users.json` beside `GRANT_PATH` | User directory; 0600, atomic rename. Created on first user, never at boot |
| `ACCOUNTS_PATH` | `accounts.json` beside `GRANT_PATH` | Account directory; 0600. Created on first extra account, never at boot |
| `GRANTS_DIR` | `accounts/` beside `GRANT_PATH` | One grant file per non-default account |
| `INVITES_PATH` | `invites.json` beside `GRANT_PATH` | Invitation codes; 0600, only hashes stored |
| `BILLING_PATH` | `billing.json` beside `GRANT_PATH` | The ledger; 0600. The balance is derived, never stored |
| `BILLING_ENFORCE` | `0` | `1` makes a negative balance refuse a request with `402` |
| `BILLING_REQUIRE_INVITE` | `1` | `1` makes `/register` require a code |
| `PROXIES_PATH` | `proxies.json` beside `GRANT_PATH` | The egress catalogue; 0600 |
| `CLAUDE_CLI_VERSION` | `2.1.303` | Version claimed on the wire |
| `STAINLESS_RUNTIME_VERSION` | `v22.19.0` | Pinned, not read from the process |
| `SANITIZE_BODY` | `true` | Identity-string replacement in `system` |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug` |

`STAINLESS_RUNTIME_VERSION` is pinned on purpose. Deriving it from
`process.version` would make the claimed runtime change with the image while the
`claude-cli/…` User-Agent beside it stayed fixed — a self-contradiction on the
wire.

## Tests

```bash
node --test 'test/*.test.js'
```

Note the glob: the bare directory form is not a test pattern. `undici@8` needs
Node ≥ 22.19, so run this on a modern Node even though the server itself only
needs what `package.json` declares.

316 checks, none of which contact Anthropic: the identity and sanitisation rules
are unit-tested, the user directory is exercised against a real temp file, the
console's authentication boundary is asserted over HTTP, the relay runs end
to end against a local stub upstream in `direct` mode, and registration plus
charging is driven over real HTTP against that same stub — invite in, token out,
one call relayed, one ledger entry written.

One check asserts the grant file is `0600`; it is skipped on Windows, where the
POSIX mode does not exist.

## Layout

```
src/
  index.js       Entry point: wiring and shutdown
  config.js      Environment validation; refuses half-configured startup
  server.js      Routes: relay, registration, console pages, console JSON API
  auth.js        Roles: relay user vs console admin; constant-time comparison
  users.js       The user directory: hashed tokens, roles, atomic writes
  invites.js     Invitation codes: hashed, single-use or bounded, fail-closed
  proxy-pool.js  The egress catalogue: candidates, checks, backoff, failover
  proxy-check.js A real request through a candidate; no credential attached
  health.js      What the wire said, so `/healthz` cannot be confidently wrong
  billing.js     Plans, the micro-dollar ledger, and what a call is charged
  identity.js    withClaudeIdentity, ensureBaseBetas
  upstream.js    Path mapping, ?beta=true
  grant.js       Atomic grant write, single-flight refresh
  admin.js       Console shell, pages, and the inline client script
  admin-style.js The console stylesheet (tokens, dark and light)
  oauth.js       PKCE, code exchange, refresh, pasted-input parsing
  login.js       Pending attempts: TTL and single use
  sanitize.js    Body identity replacement (rule order is semantic)
  transport.js   proxy/direct, raw byte relay via undici.request
```
