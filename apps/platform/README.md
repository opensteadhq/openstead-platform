# Openstead accounts — F001

This TypeScript service connects the original Studio account and organization components to Openstead-owned account data. It does not use the discarded dashboard backend or Supabase's hosted management API.

## Local development

Use Node 26, pnpm 12 and Docker Desktop. From the repository root:

```sh
pnpm install --frozen-lockfile --filter studio... --filter @openstead/platform...
pnpm --filter @openstead/platform run configure
pnpm --filter @openstead/platform run services:up
pnpm --filter @openstead/platform dev
```

In another terminal:

```sh
pnpm --filter studio dev
```

- Dashboard: http://localhost:8082/sign-in
- Account API: http://localhost:8083/health
- Account Auth: http://localhost:9999
- Local email inbox: http://localhost:8025

Create your account through the original signup form, then open its confirmation email in the local inbox. Mailpit captures confirmation, recovery and invitation emails locally; it does not deliver them to external recipients. There is no seeded account or default password.

`configure` creates ignored environment files with random credentials and preserves existing files. Account data persists in the `openstead-accounts` Docker volume. Do not remove that volume unless you intend to erase local accounts and organizations.

## Boundaries and permissions

The upstream Auth service owns account passwords, verification, refresh tokens and recovery. Openstead owns organizations, profiles, memberships, invitations and authorization. These accounts are separate from future customer project Auth instances.

Every protected request verifies its JWT and checks the live Auth session, verified email and MFA requirements. Organization endpoints enforce membership on the server. Owners manage the organization and members; administrators manage non-owner members; developers and read-only members cannot change organization settings or grant access. Members can leave, but an organization must retain an owner. Invitation tokens expire after seven days, are stored hashed, require the invited verified email and can be accepted once.

Original dashboard components, query contracts and role controls remain in use. Openstead logos, neutral icons, animated loader and preserved halftone artwork supply the branding.

## Verification

With the services running:

```sh
pnpm --filter @openstead/platform run typecheck
pnpm --filter @openstead/platform test
pnpm --filter studio exec tsc --noEmit
pnpm --filter studio exec vitest run components/interfaces/Organization/NewOrg/NewOrgForm.platform.test.tsx
```

Integration tests use real local Auth, Postgres and email delivery, create random disposable `@example.test` accounts, and remove those accounts afterward. They cover verification, isolation, invitations, role escalation prevention, last-owner protection, logout revocation and recovery-code replay prevention.

## Next steps

GitHub and Google account login use the original external-provider components. Enable each provider in the local account environment with `GITHUB_AUTH_ENABLED` or `GOOGLE_AUTH_ENABLED`, its corresponding `_CLIENT_ID` and `_CLIENT_SECRET`, and register `http://localhost:9999/callback` in the provider console. The dashboard uses `NEXT_PUBLIC_GITHUB_AUTH_ENABLED=true` and `NEXT_PUBLIC_GOOGLE_AUTH_ENABLED=true` to show configured providers. Never put client secrets in public environment variables. Recreate the Auth service after changing its environment.

GitHub and Google first account creation, returning sign-in, signup-page redirects and logout were verified in Brave against the real providers. CLI and partner account-login verification is documented below. SSO is suspended and stays disabled. Project provisioning, billing and production deployment are separate inventory items; no projects or subscriptions are fabricated here. This Compose configuration is for local development. Public launch requires production account hosting, external email delivery, provider configuration, backups, abuse controls and operational verification.

## CLI and partner account login

The original `/cli/login` screen authorizes the upstream CLI browser-login protocol. POST `/platform/cli/login` requires a verified signed-in account and takes a fresh UUID session ID and uncompressed P-256 public key. GET `/platform/cli/login/{session_id}?device_code=...` consumes the verification code once. The response uses the upstream P-256 ECDH/AES-256-GCM wire format. Codes expire after five minutes and allow at most five attempts. Tokens are random, stored hashed, expire after 30 days, and use current organization membership on every request. They remain usable independently of the browser session until revoked or expired. The original account access-token list shows these tokens and can revoke them. Scoped tokens are not implemented.

Real-service tests verify exchange/decryption, replay rejection, authentication, token listing and revocation. The original CLI screen's 20 component tests pass. This does not establish compatibility with every command of a separately distributed CLI: project/runtime command APIs are later features.

The original `/sign-in-partner#partner=google&id_token=...` entry accepts Google-issued ID tokens for the configured Google client; optional `nonce` is forwarded to Auth for verification. Tokens are removed from browser history. Unconfigured partners and invalid tokens return to sign-in rather than claiming success. Component tests cover success routing, rejection and unknown providers. A real Google-issued ID-token round trip was verified in Brave through the original partner screen, including nonce verification, loading the authenticated organizations page and logout. A temporary loopback-only OAuth relay used the existing registered callback, then was removed and the normal Auth port restored. No provider tokens were logged or committed. Stripe Projects provider onboarding remains external: Stripe directs prospective providers to provider-request@stripe.com. Stripe Projects is a separate commercial integration, not enabled by ordinary Stripe billing keys.

SSO is suspended at the owner's request; its feature flag stays disabled.

## F003 recovery and session security

Auth is pinned to v2.200.0, matching the original recovery-code UI's last-factor removal behavior. TOTP and recovery codes use upstream Auth endpoints. Recovery codes are enabled explicitly in Auth and via `NEXT_PUBLIC_AUTH_RECOVERY_CODES_ENABLED=true` in the dashboard. Auth limits incorrect recovery-code attempts and locks further attempts temporarily. The management API enforces both JWT expiration and server-session `not_after`, verified email, live session presence and MFA assurance.

Real-service tests cover password recovery and old-session revocation, MFA enrollment, AAL1 denial, code generation/rotation, old-code rejection, one-use recovery, remaining-code count, last-factor removal, refresh, expiration and logout revocation. Original component tests cover MFA and recovery states; password-reset regression tests cover revocation failure and accessible input labels. Browser verification used a disposable account: password sign-in reached the MFA challenge, the original recovery-code form authenticated successfully, account security showed nine of ten codes remaining, and logout returned to sign-in. SSO and Stripe Projects provider onboarding remain pending.

## F004 account settings and audit

Account preferences and security keep the original dashboard forms, dialogs, MFA controls, audit table, and detail panel with Openstead branding. Profile saves return the persisted profile, normalize names, preserve failed edits, disable in-flight controls, and support Cancel. Email changes use Auth confirmation sent to both the existing and new address. Changing an existing password requires its current value. Manual identity linking is enabled for configured account providers; SSO stays disabled.

GET `/platform/profile/audit` combines the signed-in account's real platform events and Auth security events. It accepts the original date-range query, exposes at most 1,000 events within the last 30 days, and never returns raw Auth payloads or credentials. Historical events without HTTP context show no method or route. Other accounts' events are excluded by the server.

The original typed-email deletion dialog sends `/platform/feedback/send` with the account-deletion category. Requests are persisted and idempotent; organization membership blocks submission on both client and server. A minute-based worker sends queued confirmation mail and executes due requests after 30 days. It rechecks membership under a user-row lock: accounts that have joined or created an organization retain their account and receive a cancellation email. Completed deletion removes Auth sessions, refresh tokens, identities, factors, profile, CLI tokens, invitations, and personal audit entries. Pending mail survives API restarts and is retried after delivery failures. Run this API continuously for scheduled processing; email delivery is to Mailpit in this local environment.

Real-service tests verify profile persistence/isolation, dual email confirmation, current-password enforcement, scoped/date-filtered audit history, idempotent deletion, organization protection, due-date processing, completion emails, and access/refresh-token revocation after deletion. The due date is advanced only for disposable test accounts. Browser checks cover profile save, reload and Cancel, audit rows/details, sign-in methods, the email-change and deletion dialogs, and logout. MFA enrollment/removal and recovery use the real-service and original component checks documented under F003. Live Brave verification completed both GitHub and Google unlink/relink cycles through the original security screen. Each remaining provider was used for a fresh sign-in while the other was disconnected, then both were restored on the same retained account. Existing-account identity conflicts and email-promotion conflicts were confirmed to reject safely; account ownership was not silently merged. Unlinking invalidates the profile cache as well as identity and audit queries because Auth can promote a different primary email.

Unconfigured repository connections and telemetry preferences are hidden through the original feature gates. SSO and Stripe Projects partner onboarding remain pending.

### OAuth password backup compatibility

Enable `GOTRUE_EXPERIMENTAL_CREATE_EMAIL_IDENTITY_ON_PASSWORD_SET_ENABLED` alongside manual linking. Auth v2.200.0 otherwise stores an added password without creating the email identity expected by the original security and unlink controls. The idempotent account migration repairs earlier verified password accounts using the same email-identity shape as Auth, updates provider metadata, and excludes unverified, deleted, anonymous and SSO accounts. Real-service tests cover first-password creation, provider unlink with a working password backup, idempotent repair and rejection of unverified-email backfill. No password hashes are returned or modified by the repair.

## F005 personal access tokens

The original access-token list, scoped creation/review sheet, permission catalog, one-time secret display, detail sheet and revocation dialog use the local Openstead API. Enable `NEXT_PUBLIC_OPENSTEAD_SCOPED_TOKENS_ENABLED=true` and set `NEXT_PUBLIC_API_DOMAIN` to the account API origin. The permissions/endpoint preview is generated from the same descriptors used for server enforcement; it does not fetch Supabase's hosted APIs or advertise an unimplemented MCP server.

Classic account tokens and scoped tokens are random opaque credentials stored only as hashes. Explicit expirations are enforced; omitting expiry means no expiration, matching the upstream Never choice. Scoped tokens can bind to selected organizations using immutable organization IDs, or account-wide resources. Creation, listing, secret-free details, last use, revocation and audit events use the original API contracts. Credentials cannot create other scoped tokens or access browser-only account/security routes. Unmapped operations fail closed. Organization operations require both the token permission and the owner's current membership/role; changing or losing that role takes effect on subsequent requests. Directory results honor bound organizations. Tokens may carry catalog permissions for features not yet implemented, but those permissions authorize no operations until matching server descriptors and runtime handlers are implemented. Role limits remain an intersection at use time, matching the original permission-review warnings.

Project selection and project-bound token issuance remain unavailable because this account-phase backend has no provisioned projects. The original empty project picker reflects that state; arbitrary project references are rejected rather than creating fictitious access. SSO and Stripe Projects onboarding remain pending.

Verification: the real-service suite covers token creation, secret-free lists/details, hashed storage, organization filtering, unknown/foreign resources, selected permissions, changing roles and removed memberships, expired and revoked credentials, account-wide organization creation, full-catalog preset acceptance, and prevention of token issuance/CLI/account-security escalation. Original component tests cover creation/review, expiry selection, one-time token acknowledgement, detail views, role warnings, deletion, search/sort and scoped-list error states. Live Brave acceptance verified classic creation, expiration display, one-time secret acknowledgement, persistence after reload and revocation; organization-scoped creation used the original organization selector, read-only preset and access-review screen, then verified saved permission details and revocation. Both temporary tokens were revoked and their temporary organization removed. The permission-details sheet now has an accessible title and visible Close button, verified in Brave. Project-bound acceptance must be completed when real project provisioning is implemented.

## F006 organization lifecycle

The original organization creation form, list, header switcher, settings form, typed-slug deletion dialog and team role controls remain in use. Identical names receive unique slugs; renaming preserves the slug and immutable ID. Server membership checks isolate organizations. Rename and delete lock the organization and recheck current ownership inside the transaction, serializing with ownership changes; successful mutations produce account audit events. Ownership handoff follows the original role flow: promote an existing member to Owner, then demote or remove the previous owner. The last owner cannot be demoted or removed. Personal-token member-write enforcement also covers the original PUT role endpoint.

The name form uses persisted query values and resets to saved values after success, so Cancel and switching between organizations use the correct name. Unconfigured AI data privacy controls are gated off before mounting through `organization:show_data_privacy`; no unsupported data-sharing or compliance claims are presented.

Real-service verification covers duplicate-name creation, listing and isolation, normalized rename, stable identity, unauthorized changes, ownership promotion/demotion, last-owner protection, deletion cleanup and audit persistence. Brave verification created two temporary organizations, renamed one, switched through the original header selector, cancelled unsaved edits, deleted both through typed-slug confirmation, and verified the final empty organization list. Ownership handoff used disposable test accounts, not the owner's real account. SSO and Stripe Projects partner onboarding remain pending; project provisioning and deletion of actual project runtimes are later inventory work.

## F007 team and invitations

The original team list, invitation sheet, resend/cancel menu, join screen, role-management panel and member-removal dialog use the Openstead account API. The original DELETE member route is implemented with current-role checks and last-owner protection. Invitation sends lock the organization, recheck the sender's current role, rotate a hashed seven-day token and send the email within the transaction. Resend uses the existing create/upsert endpoint directly, so a delivery failure rolls back without first deleting the old invite. Previous tokens stop working after a successful resend. Cancelled, expired, replayed and wrong-email invitations cannot grant membership. Team changes and invitations produce audit events. The pending SSO banner is gated off, and the join screen uses Openstead branding.

Brave acceptance used two disposable verified accounts and a temporary organization: send, resend, cancel, resend after cancellation, follow the delivered link, accept as the intended recipient, inspect developer restrictions, change to Read-only, remove the member, and sign in again to verify the organization is no longer accessible. The owner's real account was restored afterward; disposable accounts and organization were removed. Real-service tests additionally cover expiry, token rotation, replay, cross-account denial, last-owner removal, already-removed members and rejection of nonexistent project bindings. Project-specific roles require real project provisioning and remain unavailable; organization-wide roles are enforced now. SSO and Stripe Projects partner onboarding remain pending.

## F008 organization security

The original organization Security page now persists MFA enforcement through its existing GET/PATCH endpoint. A verified MFA session and current owner role are required for policy changes; role and factor checks are repeated under the organization transaction lock. Both transitions produce audit events. MFA enforcement is a baseline entitlement in the current accounts implementation; no billing or SSO entitlement is implied.

Restricted organizations remain discoverable so members can reach the original account MFA setup screen. Organization operations require an MFA-verified session with a currently verified factor. Classic, CLI and scoped access tokens cannot substitute for that session. The organization response exposes the persisted requirement, and the original navigation and setup prompt handle blocked members. Configuration-read permissions are returned for members; configuration-write permissions are owner-only. Future project routes must enforce the same organization policy when project provisioning is implemented.

Brave acceptance covered the prerequisite prompt, MFA sign-in, Cancel, Save, persisted reload, blocked-member navigation and direct-URL restriction, restored access after MFA verification, read-only controls, and turning enforcement off. The original account was restored and disposable local accounts and organization were cleaned up. Real-service tests cover server denials, token bypass, persistence and auditing; component tests cover form save/reset/rollback and permission/error states. SSO domain restrictions and Stripe partner onboarding remain pending.

## F010 organization OAuth applications

The existing Publishable apps, Authorized apps, registration/edit panel, consent screen, client-secret rows, and confirmation dialogs now call Openstead-owned endpoints. Owners register confidential applications and rotate secrets; members with configuration-read permission can inspect the app lists. Registration is organization-owned and private to its managers. The public authorization endpoint permits another organization to connect only after its owner explicitly consents. SSO and Stripe partner onboarding remain pending.

Application metadata and grants persist in PostgreSQL. Client secrets, authorization codes, access tokens and refresh tokens are stored only as hashes. Secrets are disclosed once, limited to five per app, and the last secret requires a replacement before removal. Icons are embedded PNG/JPEG/WebP images up to 32 KB; this flow does not use an external support-storage service. Current limits allow 20 registered apps per organization.

Start an authorization-code flow at `/v1/oauth/authorize` with `client_id`, an exactly registered `redirect_uri`, `scope`, `response_type=code`, a random `state` of at least 16 characters, and an S256 PKCE challenge. Requests expire after ten minutes; approved codes expire after sixty seconds and can be exchanged once at `/v1/oauth/token`. The token endpoint supports confidential-client Basic authentication or client credentials in the request body, authorization-code exchange and rotating refresh tokens. Access lasts one hour and refresh tokens thirty days. Refresh-token replay revokes the family. Callbacks require HTTPS in production; local development also accepts HTTP loopback URLs. Errors never redirect to an unregistered callback.

Organization consent remains constrained to the selected organization and requested registered scopes. Tokens cannot administer accounts or register more apps. Current membership and owner status are rechecked, and organization MFA policy applies. Revoking consent, deleting the app, or changing callback URLs or permission configuration invalidates the corresponding grants and tokens. A name-only update preserves existing consent. Standard organization-bound grants use the original upstream flow. Member-bound grants, project-specific grants and direct database token access await their dependent runtime work; their newer upstream flags remain off. Project scopes do not manufacture project runtimes or enable unavailable project APIs.

Brave acceptance used a disposable local account, organization and test OAuth client: register, preview consent, reveal the initial secret once, cancel consent, authorize, exchange the returned code, perform an actual scoped organization read, cancel then confirm revocation, verify that the already-issued token returns 401, create a replacement secret, delete the old secret, update metadata, reopen to verify masking, and delete the app. The original account was restored and disposable fixtures were removed. Real-service tests additionally verify cross-account and cross-organization denial, invalid callbacks/scopes, expired requests, PKCE verification, single-use codes, refresh rotation/replay, secret hashing, permission-change reconsent, and deletion revocation.

## F011 audit history and legal documents

The original account and organization audit tables, filters, event-details panels and selection toolbar use Openstead account APIs. Personal history combines the signed-in user's platform events and Auth events; organization history requires current owner membership and is isolated by organization ID. Current MFA and token permission checks still apply. Implemented account, organization, team, security, token and application operations produce named audit events; this is not an HTTP access log or a project-runtime log collector. Existing events without recorded request metadata keep those fields blank rather than inventing a method or route.

Retention is 30 days. Reads exclude older events immediately, and the server maintenance loop deletes expired platform and Auth audit rows every minute. Date ranges must be ordered and at most 31 days. More than 10,000 matching events returns an explicit request to narrow the range rather than silently truncating an export. Select rows in either original table to copy JSON or download a JSON file.

Legal Documents uses the upstream custom-document components and feature gate, linking to Openstead's published Terms of Service and Privacy Policy. Upstream certification reports and contractual documents are not presented as Openstead documents.

Verification: 15 real-service tests pass, including audit isolation, owner restrictions, date validation, retention, actor details and maintenance deletion. The focused original-component and utility suite passes 20 checks, and platform and dashboard typechecks pass. Brave acceptance verified account and organization histories, event overview/raw JSON, selection, a parsed downloaded JSON export, legal-document navigation and both published legal pages. The original account was restored and disposable fixtures removed. SSO and Stripe partner onboarding remain pending.

## F012 organization audit drains

The original organization audit-drain screen, destination form, custom-header editor, confirmation dialogs and list actions now use Openstead endpoints. Owners can create, edit, test and remove up to five custom HTTP destinations per organization. The existing components accept an allowed destination list and a pricing-display option so this account-phase implementation does not advertise unimplemented vendor protocols or upstream charges. Dedicated Datadog, Loki, S3, Sentry, Axiom, Last9, OTLP and Syslog adapters are not enabled; compatible receivers can consume custom HTTP JSON arrays now. SSO and Stripe partner onboarding remain pending.

Production receivers require public HTTPS on port 443 and globally routable IPv4 DNS records. Each delivery revalidates DNS and pins the selected address; redirects, URL credentials, private addresses and reserved transport headers are rejected. Certificate and hostname verification remain enabled. HTTP/1, HTTP/2, gzip and custom authentication headers are supported. Destination configuration is encrypted at rest with AES-256-GCM using a purpose-derived key from the account JWT secret; back up that environment secret and re-encrypt stored destinations before rotating it. List and mutation responses mask all header values. Editing a masked value preserves the stored credential; removing a header removes it.

A five-second delivery loop queues organization platform audit events created from the destination's creation time, sends batches of up to 50, and records acknowledgments durably in PostgreSQL. Failure uses exponential backoff from five seconds up to an hour; pending events remain eligible within the 30-day audit retention window. Delivery is at least once, including after a receiver accepts a batch but the worker crashes before committing. Receivers must deduplicate events by request_id. X-Openstead-Delivery-Id identifies a delivery batch. Removal serializes with in-flight delivery and deletes queued work. There is no replay of history from before destination creation. This exports organization platform events, not personal Auth history or project runtime logs.

Local acceptance uses only the reserved loopback receiver http://127.0.0.1:8094 while NODE_ENV is not production; other private endpoints remain blocked. Do not run that disposable receiver concurrently with the real-service drain tests, which bind the same port.

Verification: all 16 account API integration tests pass, including credential encryption/masking and preservation, organization/role isolation, denied destinations and headers, authenticated gzip delivery, failed delivery backoff, successful retry, duplicate suppression, HTTP/2 delivery and queue removal. The existing destination-form and header-utility suite passes 28 checks. Brave acceptance covered creation cancellation, persistence after reload, masked-header editing, connection success/failure/recovery, automatic retry observed at the receiver and in delivery records, deletion cancellation and removal. The original account was restored and disposable accounts, organization, receiver and fixtures were removed.

## F013 platform webhooks

The original organization and project webhook routes, endpoint form, signing-secret dialogs, delivery table, filters and detail sheets use Openstead-owned `/v2` endpoints. Owners can create, edit, enable/disable and remove endpoints, send test events, rotate secrets, inspect delivery results and replay retained events. Endpoint lists and delivery history enforce organization membership, exact organization/project scope and organization MFA. Unknown projects are rejected rather than creating runtime access. Header values and signing secrets are encrypted at rest using a purpose-derived AES-256-GCM key; header values are masked in API responses and preserved when unchanged in the edit form. JWT-secret rotation requires re-encrypting stored webhook and drain credentials first.

Signing uses the Standard Webhooks HMAC-SHA256 convention: a unique 32-byte base64 secret prefixed with `whsec_`, and headers `webhook-id`, `webhook-timestamp` and `webhook-signature`. The signature is `v1,` plus base64 HMAC of `event_id.timestamp.raw_body`, using the decoded secret. Receivers must verify the raw body, validate the timestamp tolerance, and deduplicate by event ID. Secret regeneration takes effect immediately; coordinate receiver configuration before resuming delivery. The event envelope contains `id`, `type`, `timestamp` and `payload`; stable event identity and event time are separate from delivery identity and attempt time in the original details screen.

Successful team invitation, cancellation, acceptance, removal and role changes emit durable events transactionally through the audit-event trigger, including the target identifiers and role change details. Test events are explicitly marked and target only the selected endpoint. A five-second worker sends matching events, records response codes and bounded response bodies, and retries failures with exponential backoff for at most ten attempts. Retained events and deliveries expire after 30 days. Manual test/replay is limited to ten requests per endpoint per minute, and replay keeps the original event ID for idempotency. Disabled endpoints stop delivery, and endpoint deletion removes pending work. Delivery is at least once; a worker crash after receiver acceptance can cause a repeat. Only public HTTPS IPv4 destinations on port 443 are accepted in production. DNS pinning and redirect rejection reuse the audit-drain destination protection. The non-production receiver exception is restricted to `http://127.0.0.1:8094`.

Project-scope APIs, scope isolation and the trusted project-event publisher are implemented and integration-tested against a disposable registered project. No real project runtime is created by F013. The F014/F015 provisioner and lifecycle operations, future backup/branch jobs and billing-plan operations must call the publisher when those operations exist. Their event catalog entries are available for subscriptions and tests, but do not imply working project provisioning or billing. There is no public event-injection endpoint. SSO and Stripe partner onboarding remain pending.

Verification covers signed delivery using decoded secrets, encrypted/masked credentials, rotation, ownership and scope denial, destination/header validation, failure response details, automatic retry, manual replay, filters/cursor pagination, real invitation-event delivery, project event publication and endpoint deletion. Brave acceptance covered creation and one-time reveal, reload and edit, masking, rotation, signed test delivery with failure details, automatic recovery, accurate event identity/time and deletion. Disposable account, organization, receiver and credentials were removed, and the original account restored. Platform and dashboard typechecks and the focused original webhook component suite are required before push.

## F014 project creation

Uses the upstream project creation form, password validation, region selector, security controls, organization project list and service-status components with Openstead branding. Owners and administrators can submit creation; membership, MFA policy, capacity and unsupported options are checked server-side before allocating resources. Requests return a durable `COMING_UP` project; the worker marks it `ACTIVE_HEALTHY` after PostgreSQL initialization and PostgREST readiness, or terminal `INIT_FAILED` after cleanup. No password is returned in project responses. Runtime credentials are encrypted at rest using the account secret; retain that secret with the account database.

The acceptance runtime is **development-only**, not cloud provisioning or a production deployment. Configure the ignored `apps/platform/.env`:

```
OPENSTEAD_PROJECT_PROVISIONER=docker
OPENSTEAD_DOCKER_CONTEXT=desktop-linux
OPENSTEAD_PROJECT_CAPACITY=2
```

Pull `postgres:17-alpine` and `postgrest/postgrest:v13.0.7` into that Docker context before starting the API. Restart after changing environment configuration. The default provisioner is disabled, and production rejects the development adapter. The region catalog offers only this computer; it does not advertise AWS regions. Cloud placement, managed infrastructure and production capacity require a later provider adapter.

Each development project receives its own bridge network without outbound NAT, persistent volume, resource-limited database and Data API containers, loopback-only published ports, database roles and JWT signing key. Customer SQL executes transactionally as the restricted customer database owner, never against the account database or as the runtime administrator. The upstream automatic-RLS bootstrap is recognized exactly and applied with the required event-trigger privilege. Initialization has a project-local transactional marker for safe retries. Optional unsupported HA, GitHub initialization, alternate engines and compute choices are rejected rather than silently ignored.

The gateway requires a valid project-scoped API key and leaves row access to PostgREST/RLS. Service-role keys are disclosed only to owners/administrators after MFA policy checks. Unsupported project Auth, Storage, Realtime and Functions are not reported healthy. Project usage charts and the remaining project management features are later inventory work; this feature does not implement those services. No billing charge or cloud VM is created. SSO and Stripe partner onboarding remain pending.

Verification: disposable account creation in Brave through the original form, healthy overview and persisted organization list, plus real database/API integration tests for initialization SQL, automatic RLS, restricted DB roles, cross-account isolation, API key scope, CORS, capacity rejection and failure cleanup. Test-only Docker resources are removed afterward.

## F015 project lifecycle

The original project list, general settings, restart, pause/resume, transfer and typed-name deletion components now use real lifecycle operations. No replacement settings template is introduced. Rename persists, transfer refreshes permissions immediately, and installed PostgreSQL/PostgREST versions are read from the configured runtime. Cloud upgrades and custom domains remain unavailable.

Lifecycle requests create durable jobs with one pending operation per project. Workers share a cross-process lock with provisioning. Restart and resume refresh dynamically published ports before readiness checks. Pause stops containers while retaining the volume; resume preserves the installed engine and data. Errors finish in retryable terminal states. Duplicate in-flight requests reuse their operation; conflicting operations return a conflict. Deletion returns success only after containers, volume and network are removed, API access is revoked and credentials are cleared. Removed project metadata remains for lifecycle/audit references but is excluded from listings and normal project access.

Owners and administrators can operate projects; transfers require ownership of both source and destination, current membership, applicable MFA policy and destination limits. Checks are repeated under database locks. Transfers preserve the runtime and API credentials, revoke source-organization dashboard access and disable old project webhook endpoints. Administrators must rotate credentials separately if former members knew them. Organizations containing projects cannot be deleted until projects are removed or transferred, preventing orphan runtimes.

Verification uses disposable accounts and database rows to exercise rename, restart, pause/resume, cross-account and read-only rejection, conflicts, transfer access changes, lifecycle events and full deletion cleanup. Brave acceptance covered the same original controls, transfer in both directions without reloading permissions, and approved permanent deletion with an empty project list afterward. Database contents survived restart/resume/transfer. This remains the F014 development adapter; it does not enable production cloud infrastructure. SSO and Stripe partner onboarding remain pending.

## F016 overview and connection

The original overview, infrastructure diagram, status indicators, request charts, connection popover and connection sheet now read the Openstead project's actual metadata. The development region uses a neutral server icon; no cloud location or map coordinates are invented. Database connections retain password placeholders and expose the runtime's real loopback host and port. Public JWT keys work with the Data API; server-key values stay empty in ordinary listings and require an owner/administrator reveal request with the applicable MFA policy. By-ID reveal uses the same checks as list reveal.

`NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING=true` configures the frontend for authenticated server-side database routing. The API resolves the target from the project reference and current membership, not a client connection string or encrypted-header placeholder. Hardcoded migration and connection-limit metadata reads remain enabled.

The original Studio table editor's named queries run through a PostgreSQL-aware broker. The broker rejects unsupported statements, limits batches and execution time, and routes requests to the project primary or a selected healthy read replica. Owners, administrators and developers can make database changes; read-only members are restricted to read-only transactions. Other SQL-management query names remain unavailable. Migration tables with only a version column remain readable. The installed client libraries retain their protocol/package identifiers for compatibility, and all generated project URLs point to Openstead.

Data API request counters aggregate successful, client-error and server-error responses per project/minute without storing request bodies, SQL, tokens or row data. The overview request total covers requests through the gateway, not direct PostgreSQL traffic. Counters are retained for seven days. CPU/RAM are current container snapshots; disk and historical connection telemetry explicitly remain unavailable. Branch and scheduled-backup metadata return empty lists because those services have not been configured. No backup or branch creation is implied.

Direct PostgreSQL/psql instructions and client-library connection details are usable. Unconfigured connection poolers are omitted from the development selector. Server authentication and hosted MCP instructions show the original unavailable notice rather than pointing users at another hosted service. Optional third-party agent-skill installation is omitted. Production cloud placement, project Auth/Storage/Realtime, scheduled backups, branching and long-term metrics remain later inventory work. SSO and Stripe partner onboarding remain pending.

Brave verification covered the healthy overview, original database graph, current CPU/RAM, seeded migration history, three real requests reflected in the chart, the credential popover and direct connection sheet, and unavailable server/MCP states. Integration tests connect using the displayed database coordinates, query the Data API, check actual metric increments, enforce tenant/reveal access and verify that supplied SQL cannot execute through the metadata reader. Disposable resources are cleaned afterward.

## F017 project settings

The original project General, Data API configuration, exposure selectors, hardening dialog, override-reset dialog and Dashboard preferences components use Openstead branding and routes. Rename, lifecycle controls and deletion confirmation retain the F015 implementation. Data API settings persist exposed schemas, extra search path, maximum rows and connection pool size. The development runtime permits pools of 1–10 connections; clearing the field restores its default of ten. Internal account/runtime schemas cannot be exposed. API changes require an owner or administrator and the organization's applicable MFA policy.

Saving validates the selected schemas against the project's real database, records desired configuration, recreates only that project's PostgREST container when configuration changes and waits for readiness before reporting success. The database and its volume are retained. API requests may be briefly unavailable while PostgREST restarts. Disabling the API blocks gateway requests; re-enabling retains the original insecure-object confirmation. Table/function grants and automatic table exposure use the upstream SQL builders and the restricted project database owner. Read-only members may inspect configuration but cannot mutate database privileges or runtime settings. Metadata SQL is restricted to known settings operations, single-statement read-only transactions and bounded execution; privileged override reset executes only the fixed authenticator reset operation.

A 15-second reconciliation loop repairs container configuration drift and missing PostgREST containers using saved desired state, serialized with lifecycle operations. Database-level schema overrides remain visible through the original warning and explicit reset confirmation. Failed applies return an error and restore the previous desired state for recovery. Dashboard database preferences retain the original browser-local storage behavior; only the actual primary database is offered by the current runtime. No replica or cloud provisioning is implied.

Brave acceptance covered rename persistence, Data API disable/re-enable and its security warning, row/pool settings and validation after reload, table/default-privilege changes, both hardening steps, override detection/reset and dashboard preferences. Disposable local resources are removed after verification and the normal account session is restored. SSO and Stripe partner onboarding remain pending.

Validation: 21 account/platform integration tests and 14 Data API selector/enable-state unit tests pass; platform and dashboard typechecks pass. Targeted dashboard lint has no errors (four pre-existing accessibility/migration warnings). Reconciliation regression checks verify both missing-container recovery and no restart when desired settings are unchanged.

## F018 infrastructure topology and monitoring

The original Infrastructure page, React Flow diagram, map selector, primary node, connection sheet, read-replica empty state and compute/disk chart components now use the configured Openstead runtime. The overview keeps the upstream layout. Unconfigured scaling forms and replica-creation dialogs are gated before mounting, so they do not issue unsupported configuration or billing requests. Compute resizing, disk resizing and replica creation remain the separate F019, F020 and F021 inventory items.

Topology returns only provisioned databases and routing. The development adapter has one primary, no replicas and no load balancer. Its neutral region icon and `local` placement have no geographic coordinates; selecting the original map view displays an unavailable-location notice and allows returning to the diagram. Unknown locations no longer fall back to a misleading coordinate at zero longitude/latitude. Known upstream map regions retain their original rendering.

A 30-second collector retains project-scoped resource samples for seven days. CPU usage comes from Docker accounting normalized to the container's CPU quota; RAM uses Docker's container memory percentage. Fixed, bounded PostgreSQL reads collect database size and current client connections, including monitoring connections. Concurrent charts reuse a recent sample. Requested time windows and aggregation intervals are validated; charts aggregate actual retained samples without filling gaps with zeroes or backfilling history. Deleting a project cascades its metric rows.

Metrics enforce membership, database scope and organization MFA. Paused projects return an actionable conflict; failed runtime measurements return an unavailable error. Missing filesystem allocation, WAL/system accounting and disk IO-budget metrics are explicitly unavailable, rather than presenting the Docker host's disk as a provisioned project disk. The original disk card still displays the measured database size when disk-capacity percentages are unavailable. Project endpoints and direct PostgreSQL coordinates remain the actual configured Openstead addresses.

Brave acceptance covered the primary graph, resource and connection readings, database-size card, map availability notice and return to diagram, direct connection sheet, paused metrics error state and recovery through the original Resume dialog. Disposable resources were cleaned up and the normal account session restored. SSO and Stripe partner onboarding remain pending.

Validation: all 22 platform integration tests and 63 focused infrastructure/chart/metrics unit tests pass. Both platform and dashboard typechecks pass. Targeted dashboard lint reports no errors and six existing upstream warnings. Regression coverage checks topology scope, real samples, history aggregation, unsupported metrics, invalid windows/identifiers, MFA, paused projects and unavailable runtime measurements.

## F019 compute sizing and resizing

The original compute radio cards, resource labels, review/cost breakdown and confirmation dialog now control the development runtime. The Openstead catalog exposes only Nano (512 MiB, 0.5 vCPU) and Micro (1 GiB, 1 vCPU). Both explicitly cost $0/month locally; no payment is collected and no cloud VM is created. Hosted compute prices and provider-backed resizing are not configured by this development adapter. Unsupported sizes are rejected by the server instead of falling back to upstream offers. The local API type overlay adds the supported Nano update identifier without modifying generated upstream declarations.

Owners and administrators can request a resize with the organization's MFA policy enforced. Capacity checks reserve headroom for the account services and other active/pending project allocations. A downgrade is rejected when observed working memory is too close to the target limit. Creation honors the same requested size and capacity catalog. Requests persist a durable operation before resource changes; identical pending requests reuse that operation and conflicting lifecycle/configuration actions are rejected. Operation status survives page reload and server restart.

The worker serializes with project lifecycle/provisioning/configuration changes, stops the database and Data API, updates the database container's CPU/memory/swap limits, restarts the same containers and verifies both actual limits and API readiness. The database volume, credentials and configured API settings are retained. Success updates the authoritative size and current connection ports. Failure attempts to restore the previous limits and restart the runtime; failed recovery leaves an explicit unhealthy state. Restart/resume reapply the recorded compute limits before readiness checks. Audit events distinguish requested, completed and failed resizing. There is no data-volume resizing or change to database connection limits in this step.

Brave acceptance covered supported resource/cost labels, selection, review cancellation, successful upgrade, disabled in-progress controls, a disposable injected failure with rollback to the previous size, and successful downgrade retry. The seeded database row survived all browser operations and was verified before cleanup. The normal account session was restored. SSO and Stripe partner onboarding remain pending.

Validation: the full 23-test platform integration suite passes. Creation and compute acceptance were rechecked after tightening transactional capacity reads. The 98 focused compute, cost-review, chart and metric tests pass; platform and dashboard typechecks pass. Targeted lint reports no errors and two existing upstream style warnings. Monitoring queries refresh after a resize finishes, and polling reuses stable query keys with current collection windows.

## F020 local block disks

Opt in with `OPENSTEAD_BLOCK_STORAGE=localstack` and `OPENSTEAD_LOCALSTACK_ENDPOINT=http://127.0.0.1:4566` in the ignored platform `.env`. The endpoint is restricted to local HTTP, uses test resources only, and cannot fall through to AWS. Start an authenticated LocalStack instance separately, and build the runtime image before provisioning projects:

```sh
docker --context desktop-linux build -t openstead-local-block-postgres:17 apps/platform/runtime/block-disk
```

Use the context configured by `OPENSTEAD_DOCKER_CONTEXT`. This remains a development adapter, rejected in production. LocalStack supplies emulated EBS volume identities and control operations. The Openstead adapter owns the physical backing file: a separate ext4 image inside each project's named volume, mounted exclusively for that project's PostgreSQL data. This does not use or resize the Docker host filesystem and is not hosted AWS storage. The trusted local runtime requires privileged mounting; customer database roles remain non-superusers. No Docker socket is exposed inside project containers.

New projects receive a 1 GiB disk and support growth up to 4 GiB. The original Disk section, numeric size field, review breakdown and confirmation dialog show the supported range and zero local cost. IOPS, throughput tuning, autoscaling, shrinking and provider performance guarantees are unavailable. Existing projects with legacy directory volumes are not reformatted or silently migrated; their disk controls report that resizing is unavailable.

Disk updates enforce current ownership/admin permissions, organization MFA and lifecycle serialization. A durable job is committed before resizing. Duplicate pending requests reuse its ID, conflicting project operations are rejected, and page reloads recover operation state. The worker updates the emulator, expands the owned image, refreshes its loop device and runs online ext4 growth. Completion requires measured backing-file and mounted-filesystem sizes, not an emulator success response. Restart mounts the existing filesystem without formatting it. Failures retain the data, expose a failed operation and allow retrying the requested size after runtime recovery; there is no shrink or claimed rollback after irreversible growth. Missing emulator metadata can be recreated without replacing the filesystem. Deleting the project also removes its emulated volume identity.

Project-scoped filesystem, WAL and remaining disk usage now join retained CPU, RAM, database-size and connection readings. Missing historical disk samples stay missing. Unsupported disk IO-budget metrics remain explicitly unavailable. Request, success and failure audit events distinguish the stages of disk resizing. SSO and Stripe partner onboarding remain pending.

Brave acceptance verified the original disk field and review dialog, cancellation without allocation, rejection of shrinking, an online 1-to-2 GiB resize, persisted configuration after reload, a disposable injected disk-access failure, recovery through the original Restart dialog, and a successful retry to 3 GiB. The seeded row remained visible through the Data API after resizing, restart and retry. The private test window and disposable account, organization and project were removed; the normal browser session was preserved.

Validation: the full 24-test platform suite passes, including measured filesystem growth, data preservation, restart, retry, permission/MFA checks, duplicate requests and conflicting-operation rejection. The 109 focused disk/compute/chart tests and both typechecks pass. Targeted dashboard lint has no errors and two existing upstream style warnings. The emulation does not enable production cloud storage or charge a payment method.

## F021 read replicas

The original read-replica dialog, region selector, pricing breakdown, inventory table, topology nodes, lag chart, detail page and restart/drop confirmations now operate against Openstead. The development adapter supports one replica per block-storage project in the actual `local` placement. It matches primary compute and disk allocations, costs $0 locally, and does not claim geographic hosting, hosted billing, automatic failover or a load balancer. SSO and Stripe partner onboarding remain pending.

Replication uses PostgreSQL 17 physical streaming: an internal replication role, project-network authentication, a physical slot and `pg_basebackup` initialize an independently mounted ext4 disk. Customer database roles remain non-superusers. Primary WAL retained for a disconnected slot is bounded; a replica that falls behind retained WAL must be recreated. Replication is asynchronous. No promotion or failover is provided by this feature.

Create, restart and drop requests enforce current membership/admin permissions and MFA and persist an operation before runtime changes. Capacity accounts for primary and replica memory. Workers serialize with project provisioning, lifecycle, compute, disk and API configuration. Partial initialization reaches a terminal failure with cleanup and a visible recovery path. Parent deletion removes replica containers, disks and emulated volume records. Dropping a replica removes its physical slot while preserving primary data. Pause/resume, compute changes, disk growth and API configuration updates propagate to replicas. The health collector only updates rows with no queued operation, preventing stale health checks from overriding restart/delete state.

Replica REST endpoints require the primary project's API key and only route GET/HEAD requests; writes stay on the primary. PostgreSQL recovery also rejects direct writes to the standby. Opaque replica selectors route supported dashboard read-only metadata queries only after checking ownership within the requested project; they contain no database credentials. Fixed primary-side reads measure streaming health, byte lag and time lag. Unknown time lag remains unavailable rather than becoming zero. Seven-day lag samples power the original detail chart, with project and replica scope enforced. No load-balancer URL is shown when none exists.

Brave verified region selection, cost breakdown, cancellation without allocation, creation, healthy topology and live lag, detail URL/history, restart and recovery, the count limit, drop cancellation and completed removal. A new primary write appeared on the restarted replica. After removal, both rows remained visible on the primary. Disposable resources were removed and the private test session closed.

Validation: 25 platform integration tests and 173 focused infrastructure/replica/disk tests passed. The extended F021 check additionally verifies replica metadata routing, cross-project rejection, standby write rejection, primary writes, compute/disk propagation, pause/resume, API settings propagation, slot cleanup, failed initialization and recovery cleanup. Platform and dashboard typechecks pass. Targeted lint has no errors and three existing grant-migration warnings.

## F022 high availability

The original project-creation switch and Multigres infrastructure diagram are wired to a pinned upstream runtime. This development adapter starts three Postgres/pooler nodes, three gateways, orchestration and topology services inside a project-specific container and network. A stable gateway routes traffic after automatic consensus failover. Random per-project credentials are encrypted in platform storage; neither the topology API nor its diagram receives database credentials. Multiadmin is bound to a dynamic loopback port and exposes only authenticated, project-scoped GETs for poolers and gateways. Each request verifies that the mapped port still belongs to that project container; cleanup clears the stored admin port before releasing runtime resources. Bounded live probes mark unreachable nodes unhealthy; routing terms select the newest primary when an outgoing node's topology record remains stale.

Build from the repository root with `node apps/platform/scripts/build-ha.ts`, then set `OPENSTEAD_HIGH_AVAILABILITY=multigres-local` in the local platform `.env` and restart it. The build checks out upstream commit `a0e8997bb91392bcfec0b7827f69628760e6281f`. An existing clean checkout of that exact revision can be reused with `OPENSTEAD_MULTIGRES_SOURCE=/path/to/multigres node apps/platform/scripts/build-ha.ts`; the script rejects modified or mismatched checkouts and never deletes a supplied source directory. Default mode is disabled, and creation fails before allocating a project when the image or adapter is unavailable. This adapter refuses to run in production. Docker needs capacity for the fixed cluster allocation of 3 GiB RAM and 2 CPUs, with additional capacity reserved for platform services. Runtime cost is explicitly $0; no cloud service is allocated or billed.

All three database nodes share this computer. Node-failure testing does **not** establish resilience to a host, disk, topology-store or availability-zone outage. Hosted placement, redundant topology services, backup/restore, production billing and operational recovery remain separate infrastructure work. The upstream quorum safety check remains enabled; this wrapper does not opt into unsafe initial-cohort bootstrap.

Cluster size is fixed at creation. Pause, resume, whole-cluster restart, extra read replicas, and compute/disk resizing return explicit errors rather than modifying a live cluster through single-instance controls. Per-node compute badges are omitted because this adapter limits resources at the combined cluster level; metrics on the primary card are labeled Cluster. Ordinary project behavior remains unchanged.

Brave acceptance covered the original creation form, generated database password, provisioning, original topology diagram, automatic primary change, unhealthy-node display, node recovery, sizing restrictions and local-cost/placement notices. A frozen primary pooler was replaced by a surviving node; data committed before failure and a write after failover were both retained through the original gateway. All nodes became healthy after resuming the failed pooler, with one primary. Disposable browser resources were removed. Table Editor and SQL Editor queries still reach the existing unsupported-query handler; these screens are not part of the completed HA acceptance. SSO and Stripe partner onboarding remain pending.

Validation: all 26 platform integration tests and 126 focused creation/topology tests passed. The final admin-port isolation change was additionally checked by rerunning the F015 lifecycle and F022 failover integration tests; both passed. Platform and dashboard typechecks, targeted dashboard lint, wrapper shell syntax and formatting checks pass. The pinned runtime build script also passed using the clean upstream checkout.

## F023 Table Editor

The original Table Editor uses the Openstead SQL broker for schema, table, column and row operations, role impersonation, and CSV import/export. Query planning uses PostgreSQL's parser, preserves atomic batches and enforces project membership, MFA, write permissions, read-only transactions and execution deadlines. Primary and replica selectors are opaque and project-scoped. Arbitrary SQL Editor execution is separate from this feature. Unconfigured AI filtering is hidden while the original manual filter controls remain available.

The follow-up supports the upstream session-local row-count helper and preflight EXPLAIN. Impersonated counts use the upstream read-only path. Sequence updates and analyzed write statements still require write access. Planner regressions cover both permitted and rejected statements; a live existing-project check verified the temporary function, JSON EXPLAIN and exact 208-row count. The fresh-project integration regression currently requires restoring the stopped local block-storage emulator before it can run successfully.

Brave checks exercised table/column creation, insertion, cell editing, anonymous RLS impersonation, CSV import/export and pagination with a visible 208-record count. Remaining manual filter/sort checks were interrupted by native browser timeouts and are not claimed verified. SSO and Stripe partner onboarding remain pending.
