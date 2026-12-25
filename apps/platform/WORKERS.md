# Quota and email workers

The platform server starts both workers after database migrations. Pending work survives process restarts. Existing dashboard usage cards and account/team forms are reused.

## Quotas

- Function invocations reserve usage atomically under an organization lock before execution. Every admitted invocation counts, including failed responses.
- HTTP response bytes and Realtime outbound bytes feed organization transfer usage. Realtime connections recheck limits every five seconds.
- The quota sampler measures database bytes, Storage object metadata bytes, and Auth users with a sign-in in the billing period once per minute. Latest readings enforce limits; hourly snapshots support daily/history usage cards. Usage events are idempotent and retained for 400 days.
- Free plans enforce included limits. Paid plans enforce them when the spend cap is enabled. Subscription billing periods come from Stripe; accounts without a subscription use UTC calendar months.
- At 80% and 100%, billing recipients receive deduplicated notifications linking to the original usage page. Requests above limits return an actionable error. Deletion and Auth recovery/logout remain available.
- In production, missing or older-than-five-minute resource samples fail closed. One unavailable runtime does not stop sampling or notifications for the others.

These are gateway admission quotas, not physical disk or database-role limits. In-flight responses, concurrent Storage/database writes, direct PostgreSQL connections, SQL functions, GraphQL writes, and direct runtime access require resource-level enforcement before treating these as hard spending guarantees. Transfer accounting occurs after delivery and is not a per-byte prepaid reservation. The Auth sample uses `last_sign_in_at`; refresh-only active-user accounting is not yet authoritative. No overage prices or Stripe meters are invented by this worker.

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
