# Quota and email workers

The platform server starts both workers after database migrations. Pending work survives process restarts. Existing dashboard usage cards and account/team forms are reused.

## Quotas

- Function invocations reserve usage atomically under an organization lock before execution. Every admitted invocation counts, including failed responses.
- HTTP response chunks and Realtime frames atomically allocate transfer usage before being forwarded. Concurrent requests cannot both spend the last bytes. A response is interrupted when its next chunk cannot fit; it is not silently delivered beyond the capped allowance. Realtime also rechecks limits every five seconds.
- The quota sampler measures database bytes, Storage object metadata bytes, and Auth users with a sign-in in the billing period once per minute. Latest readings enforce limits; hourly snapshots support daily/history usage cards. Usage events are idempotent and retained for 400 days.
- Free plans enforce included limits. Paid plans enforce them when the spend cap is enabled. Subscription billing periods come from Stripe; accounts without a subscription use UTC calendar months.
- At 80% and 100%, billing recipients receive deduplicated notifications linking to the original usage page. Requests above limits return an actionable error. Deletion and Auth recovery/logout remain available.
- In production, missing or older-than-five-minute resource samples fail closed. One unavailable runtime does not stop sampling or notifications for the others.

Transfer and invocation counters use atomic admission. Storage/database size still uses sampled admission: concurrent writes, SQL functions, GraphQL writes, and direct runtime access are not hard logical plan-size limits. Do not advertise those sampled counters as absolute spending guarantees. Recovery and deletion responses intentionally remain accessible at the cap; their bytes are recorded afterward. Direct database/pooler traffic and log-drain delivery are outside this HTTP/WebSocket transfer guard. The Auth sample uses `last_sign_in_at`; refresh-only active-user accounting is not yet authoritative. No overage prices or Stripe meters are invented by this worker.

## Runtime resource limits

The development Docker adapter reconciles each running primary and replica against the selected compute size: CPU quota, RAM cap, bounded swap, and process count. Ownership labels must match before any update. Reconciliation also covers older or restored containers that lost CPU/process settings. Compute resizing applies the same process bound.

The retained test primary was verified with 0.5 CPU, 512 MiB RAM, 128 processes, and its existing 1 GiB ext4 database filesystem. Reconciliation updates cgroup controls without restarting the database. It does not convert an ordinary legacy Docker volume into a bounded filesystem.

Production is still gated: `project-runtime.ts` rejects the Docker adapter with `NODE_ENV=production`, and `project-block-storage.ts` rejects LocalStack disks in production. A production compute/block-storage/object-storage adapter must enforce tenant disk and network limits before public deployment. This change does not provide that adapter, a hard object-storage filesystem cap, or an authoritative refresh-only MAU limit.

## Mail

Invitations enqueue in the membership transaction. Account-deletion messages, usage alerts, and verified Stripe billing events use the durable account mail queue. Account signup/password recovery still use the forked Auth service's mail configuration; they do not pass through this queue.

A five-second worker claims due messages with `FOR UPDATE SKIP LOCKED`. Failed messages back off independently, leaving other recipients deliverable. Ten failed attempts park a message for operator review. Sent rows are retained for 30 days. SMTP acceptance and database commit cannot form one transaction: delivery is at least once, with a stable Message-ID across retries, not exactly once.

Production requires a verified sending domain and these environment variables on the platform service:

```dotenv
SMTP_HOST=<provider-host>
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<provider-user>
SMTP_PASSWORD=<provider-password>
MAIL_FROM=Openstead <notifications@your-verified-domain>
```

Use `SMTP_SECURE=true` for implicit TLS (normally port 465). Production requires TLS and validates certificates. Both authentication fields must be supplied together. Configure the Auth service's corresponding SMTP settings separately. Secrets belong in deployment secrets or ignored environment files.

From `apps/platform`, inspect queue counts without exposing recipients, bodies, or credentials:

```sh
node --env-file=.env scripts/mail-queue.ts status
node --env-file=.env scripts/mail-queue.ts retry <failed-message-id>
```

Only a failed unsent message can be requeued. Investigate provider/domain errors before retrying. Restrict database and operator access: unsent invitation bodies contain invitation links.

## Verification

```sh
node --env-file=.env --test test/quota-mail.test.ts
node --env-file=.env --test --test-name-pattern=F007 test/accounts.test.ts
pnpm typecheck
```

Disposable tests cover concurrent counter reservations, event deduplication, monthly rollover, stale production samples, retry/backoff and non-starvation, concurrent mail claiming, real local SMTP delivery, usage alerts, and billing recipients. The in-app browser was used to verify original usage cards and the resulting Mailpit messages. Local Mailpit delivery does not verify external production deliverability, domain authentication, or a live Stripe webhook.

Live GitHub webhooks, Vercel, Zoho SSO, Stripe partner onboarding, and the warehouse remain deferred.

## Resend configuration and live verification

Both the notification worker and account Auth service can use Resend SMTP (`smtp.resend.com`, port 465, TLS, username `resend`, password set to a send-only API key). The existing verified Openstead domain and existing restricted credential were reused. No key is committed.

For local development, Mailpit captures messages and relays real recipients through Resend. Reserved test/example/local domains stay in Mailpit and are never forwarded. Relay SMTP errors propagate to the sender so queued delivery can retry. Only loopback ports expose the local inbox and SMTP listener.

With `RESEND_API_KEY` and `AUTH_SMTP_FROM` in the ignored platform environment:

```sh
node --env-file=.env scripts/configure-resend.ts local
# For a deployed environment that sends directly instead of using Mailpit:
node --env-file=.env scripts/configure-resend.ts direct
```

The script verifies SMTP authentication before updating the ignored `.env`, and keeps it mode 0600. Restart the platform and recreate Auth/Mailpit after changing configuration. `direct` configures both mail clients; it does not deploy the application or bypass the production runtime gates above.

The original in-app account recovery form sent a real email; Resend's dashboard confirmed delivery to the account owner. A durable queued notification and a local relay message also received delivery confirmations. The original usage page displayed a filled transfer allowance and the gateway rejected the next request. The original infrastructure page rendered the retained database and disk controls. Temporary quota fixtures were removed after verification.
