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

The original typed-email deletion dialog sends `/platform/feedback/send` with the account-deletion category. Requests are persisted and idempotent; organization membership blocks submission on both client and server. A minute-based worker executes due requests after 30 days; the durable mail worker delivers queued messages independently. It rechecks membership under a user-row lock: accounts that have joined or created an organization retain their account and receive a cancellation email. Completed deletion removes Auth sessions, refresh tokens, identities, factors, profile, CLI tokens, invitations, and personal audit entries. Pending mail survives API restarts and is retried after delivery failures. Run this API continuously for scheduled processing; email delivery is to Mailpit in this local environment.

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

The follow-up supports the upstream session-local row-count helper and preflight EXPLAIN. Impersonated counts use the upstream read-only path. Sequence updates and analyzed write statements still require write access. Planner regressions cover both permitted and rejected statements; a live existing-project check verified the temporary function, JSON EXPLAIN and exact 208-row count. The fresh-project F023 integration regression passes after restarting and warming the licensed local block-storage emulator. The final full platform run passed all 35 tests after removing the disposable browser fixture and resetting the local Auth test rate limiter. The 25 focused editor tests and both typechecks pass; targeted lint has no errors and retains existing upstream warnings.

Brave checks exercised table/column creation, insertion, cell editing, anonymous RLS impersonation, CSV import/export and pagination with a visible 208-record count. Follow-up Brave checks verified numeric filtering (six matching rows), ascending and descending sorts, filter removal, schema creation/switching, column comment editing, table rename/restoration and duplication preserving all five rows. The Definition tab now displays the original catalog-generated SQL; failures render the existing error component instead of a blank editor. Renaming a table with realtime disabled no longer attempts to create an unnecessary publication. After action-time confirmation, Brave verified row deletion (five records to four), column deletion and table deletion using the original dialogs. The disposable project, schema, organization/account, runtime, disks, probe volumes, exported CSV and test windows were cleaned up; LocalStack and the development servers remain running. SSO and Stripe partner onboarding remain pending.

## F024 SQL Editor

The original Monaco editor, Run controls, result grid, templates, snippet menus, favorites, sharing dialogs and folder tree now use Openstead execution and content storage. The existing Run control offers Cancel while a database query is running. History uses the original tabs and results-grid components and retains only the signed-in account's last 100 runs per project, including SQL text, outcome and duration. Saved SQL remains untrusted content and executes only after an explicit Run action.

Execution uses the restricted project database owner, membership/role and MFA checks, project-scoped primary/replica selectors, PostgreSQL parsing, atomic batches, streaming result reads capped at 10,000 rows and a 30-second hard batch deadline. Read-only members cannot write, including through functions or data-changing CTEs; replicas remain read-only. Cancellation is scoped to the initiating account and project and cannot cancel another account's job. Server-owned transaction boundaries, session-authorization restrictions and database/host-level command restrictions remain enforced. SQL errors are returned through the original editor error display. Commands requiring superuser privileges, separate database creation, COPY streams/programs, session settings or execution outside a transaction are not provided by this broker. Templates depending on unavailable extensions or project services still require those services to be configured.

Private queries and folders are account/project scoped; shared queries remain inside their project. Snippet authors own updates and deletion. The server derives ownership and project IDs rather than trusting supplied metadata. Folder moves validate ownership and reject cycles; deleting a folder preserves remaining snippets at the root. Search, pagination, favorite counts, rename and visibility updates persist. Folder-list responses contain metadata only, allowing the original SQL content boundary to load and brand text on demand. Tree instances reset their internal node inventory when IDs change, preventing stale references after deletes, sharing or favorite updates.

Brave acceptance verified query execution/results, cancellation (recorded at 516 ms), autosave and reload, rename, folders, moving a query, favorites, share/unshare, the version template, JSON EXPLAIN, durable history, query deletion, folder deletion and the post-delete sidebar regression. Disposable accounts, organizations, projects, runtime disks, history, readiness volumes and test windows were cleaned up. SSO and Stripe partner onboarding remain pending.

Validation: all 28 API integration tests passed in the broader platform run. Its new planner regression caught SELECT INTO classification; after correcting that AST field, all nine planner tests and both affected F023/F024 API tests passed again. The 226 focused SQL/content UI tests, platform/dashboard typechecks and formatting checks pass. Targeted lint has no errors; existing upstream warnings remain.

## F025 Schema Visualizer

The original schema selector, relationship diagram, table search, layout controls, table/column menus and SQL/Markdown/image exports use Openstead project metadata. Policy introspection now goes through the existing permission-checked SQL broker, including read-only membership, project isolation and organization MFA enforcement. Failed enum or policy reads show the existing error component and disable Markdown export instead of silently exporting incomplete metadata. Image download filenames use Openstead branding.

Composite foreign keys retain an edge for every source/target column pair while duplicate catalog relationships are removed. Self-references and outgoing cross-schema placeholders retain the original rendering. Incoming cross-schema relationships remain outside the upstream visualizer's supported layout. Superseded asynchronous schema builds cannot overwrite a newer selection.

Validation: seven graph/Markdown unit tests and the F025 real-database integration test pass; the original pg-meta table/policy schemas validate the API responses. Dashboard and platform typechecks pass. Targeted lint has no errors and one existing upstream Tailwind warning. Brave verified the five-table graph, all six relationship edges (including self-reference, cross-schema and both composite pairs), populated/empty schema switching, table search/focus and SQL-copy success. Remaining Brave acceptance checks: Markdown clipboard contents, PNG/SVG downloads, layout persistence and table/column menu navigation. Native Brave input repeatedly lost focus to concurrent browser use; those remaining checks are not reported as passed. The disposable F025 fixture is retained for continuing acceptance. SSO and Stripe partner onboarding remain pending.

## F026 Database Objects

The original Functions, Indexes, Publications, Enumerated Types, Database Tables and Table Editor components now route their catalog queries and object mutations through the Openstead SQL broker. Function creation/update uses a separate parser mode so regular table introspection still permits only its named temporary catalog helpers. Index, publication, view, materialized-view and foreign-table deletion statements retain write classification. Database roles, membership, organization MFA, project/replica selection, transaction boundaries, restricted database ownership and query deadlines remain enforced. Unsupported query names and host/database administration statements remain rejected.

Views and materialized views use the existing SQL Editor for creation and their original catalog Definition and data tabs. Foreign tables require a configured foreign-data wrapper/server; this feature does not provision arbitrary external integrations or give project roles superuser access. A disposable same-project PostgreSQL foreign table was configured solely for local acceptance, with password authentication and no external destination. Original controls and documentation links are retained; visible managed-publication and Assistant labels use Openstead branding.

Validation: ten planner tests and the F026 real-database lifecycle/permissions integration test pass. Direct execution of the original pg-meta builders verified function creation/list/update, publication creation/list/update, index listing, and view/materialized-view metadata. Dashboard/platform typechecks pass; targeted lint has no errors and seven existing upstream warnings. Brave verified function creation, invalid-definition errors and editing; index creation; publication event and table membership changes; enum updates; all four relation types in the table list; view/materialized data and SQL definitions; and foreign-table reads. After confirmation, Brave verified the original function, index, enum, view and materialized-view delete dialogs, plus foreign-table deletion through the original SQL Editor and destructive-query confirmation. All six deletions persisted in PostgreSQL. Dropping the foreign table preserved its source row. The remaining F026 schema, function, index, publication, foreign server/user mapping, extension, saved cleanup query and history were removed, and the test window was closed. The separate F025 fixture was preserved and its five public tables loaded successfully after cleanup. No implementation failure was found during these final checks. SSO and Stripe partner onboarding remain pending.

## F027 Database Access Control

The original Policies, Roles and column-level privilege components now use the Openstead project SQL broker for policy and role mutations. Policy and role DDL, table/column grants and ownership changes retain write classification, membership checks, organization MFA, primary/replica restrictions and transaction deadlines. Project database owners can manage custom roles through PostgreSQL CREATEROLE. Existing runtimes receive this capability only during an authorized role write, through a fixed, timeout-bounded administrator statement; user-supplied SQL still runs as the restricted project owner. New runtimes initialize the same capability. Managed administrator roles remain protected, and the original role form disables unsupported database-creation, superuser, replication and RLS-bypass attributes.

Column-privilege introspection now reads the public `pg_roles` catalog instead of `pg_authid`. It needs role IDs/names and membership only, so it no longer requires access to password-bearing catalog data. A real non-superuser regression verifies that column grants can be listed without granting access to that catalog. Existing Policies and managed-role labels use Openstead branding. The original column-privilege feature-preview gate remains intact.

Validation: all 11 SQL planner tests, the F027 real-database access-control integration test, 48 focused role/policy UI tests and the non-superuser pg-meta regression pass. Platform, dashboard and pg-meta typechecks pass. Targeted lint has no errors and one existing upstream warning. Real pg-meta builders passed role create/update/delete, policy create/update/delete and table/column grant/revoke operations. Integration checks established actual RLS filtering before/after policy changes, per-column access, ownership transfer/restoration, read-only and outsider denial, MFA enforcement, and rejection of superuser, server-file and managed-administrator escalation attempts. Disposable role credentials were verified through real PostgreSQL connections: login worked, rotation rejected the old password and accepted the new one, and NOLOGIN rejected subsequent connections.

Brave verified policy creation, editing and confirmed deletion; non-login role creation and confirmed deletion; protected managed-role grouping; and the original column-privilege preview's enable/disable gate, column-only grant/revoke and table-wide grant/revoke controls. PostgreSQL checks confirmed those changes persisted. The two disposable rows were preserved until cleanup. The F027 schema, roles and related query history were cleaned up, the preview preference was restored, and the test window was closed. The separate F025 fixture remains intact. Role password changes were not performed in Brave. SSO and Stripe partner onboarding remain pending.

## F028 Triggers and Extensions

The original data-trigger form/list and event-trigger SQL templates now route through Openstead's project SQL broker. Data triggers use the restricted project owner for creation, updates and deletion. PostgreSQL event-trigger statements are parsed into structured operations; the broker calls a fixed function in an administrator-owned, protected namespace. It quotes identifiers and tags, limits operations/events/modes, requires a zero-argument event-trigger function owned by the project owner, and rejects changes to managed callbacks. Customer function definitions and all other SQL continue to run as the project owner. The helper participates in the same transaction, so failed batches roll back both functions and event triggers.

Privileged helper execution disables event callbacks. Administrator maintenance connections default to `event_triggers=off`, preventing customer callbacks from inheriting maintenance privileges. Read-only transactions cannot mutate event triggers even by calling the helper directly. Membership, MFA, replica write restrictions, statement/lock deadlines and protected namespace ownership remain enforced. Managed and customer event triggers retain the original list/actions, with explicit metadata distinguishing protected callbacks.

Extension catalogs expose the installed/default versions and whether the distribution supports an unprivileged installation. Trusted extensions use the original schema/version modal and database-owner installation path. Unsupported privileged installations and managed extensions have disabled original controls with explanations. Arbitrary provider libraries, extension binary installation and extensions absent from this PostgreSQL distribution are not supplied by this feature.

Validation: 12 parser/planner tests, the F028 real-database integration test, three original trigger utility tests, ten original database SQL grant tests, and platform/dashboard/pg-meta typechecks pass. Integration verified data-trigger execution and disabling/enabling, event callback execution as the project role, maintenance callback suppression, managed-function protection, read-only helper rejection, transaction rollback, event disable/delete, trusted extension install/remove, invalid-version errors, project isolation and MFA. In-app browser acceptance verified local sign-in, original data-trigger creation and rename/disable, event-trigger SQL creation, default-filter visibility and confirmed deletion, and trusted citext installation/removal. Browser testing exposed and fixed customer events being hidden under the administrator owner and installation failing when the extensions schema was absent. The browser-created event callback was verified to execute as postgres; the F028 schema and events were cleaned up while retaining the separate F025 fixture. Native Brave verification remains unperformed. SSO and Stripe partner onboarding remain pending.

## F029 Database Connection Configuration

The original database settings, connection-pooling form, password-reset dialog, SSL confirmation and network-restriction components now use Openstead's connection configuration endpoints. Each non-HA development project has a pinned PgBouncer sidecar with stable, loopback-only transaction and session ports. Both endpoints enforce the configured CIDR allowlist and optional TLS requirement, while the separate internal management connection keeps dashboard access available. The downloadable project certificate supports certificate-validated clients. Pool sizing is validated from 1–25 server connections per user/database and client capacity is fixed at 200 for this development adapter. Configuration, certificate and endpoint ports persist across pooler and project restarts.

Database password changes update PostgreSQL and encrypted control-plane credentials, disconnect old connections and reconcile pooler credentials. Custom LOGIN roles authenticate through a protected administrator-owned lookup function; the pooler's dedicated role has no customer table access. Database timeout updates restart pooled connections so new defaults apply. Connection mutations retain organization membership, owner/admin, active-project and MFA checks. Failed applies remain marked incomplete and subsequent authorized reads reconcile the saved state. Local High Availability connection configuration remains explicitly unavailable through the original notice component; these loopback development endpoints do not supply a public production connection service. Automatic suspicious-traffic detection is not enabled, so the network-ban list is empty.

Validation: the real-database F029 integration test passes pooling limits, TLS with certificate validation on both ports, rejection of non-TLS connections, CIDR denial with continued management access, statement timeouts, primary/custom-role password rotation, NOLOGIN, protected role/function access, invalid input, role/MFA/project isolation, recovery from incomplete reconciliation and stable-port restart persistence. Platform and dashboard typechecks pass; 37 focused UI tests pass. Targeted lint has no errors and four existing warnings. In-app browser checks passed pool-size save, invalid-size rejection, cancellation and restoration to 15; SSL enforcement and persistence; restriction creation and persistence; certificate download; the empty network-ban state; and opening the original password dialog. The user completed password entry/submission in the original browser dialog. Follow-up checks verified the updated encrypted credential matches both pooler endpoints, with successful non-TLS and certificate-validated TLS connections through both transaction and session modes. The five existing fixture tables remain intact and render in the original browser table list. Temporary SSL enforcement and CIDR restrictions were restored through the original controls to SSL optional and IPv4/IPv6 allow-all; pool size is restored to 15. A browser reload and direct database checks confirmed all restored settings persisted. No additional implementation failure was found during final acceptance. SSO and Stripe partner onboarding remain pending.

## F030 Database Version Upgrades

The original service-version section, upgrade confirmation, progress screen, failed-upgrade banner and upgrade-log viewer now use Openstead's upgrade API. The account feature gate is enabled. Current versions and the approved PostgreSQL 18 target display with Openstead branding. Upgrade requests require an organization owner or administrator, membership and MFA; status and logs remain project-scoped. The backend validates the target/release channel, checks active state, replicas/replication slots, installed extensions, additional databases, prepared transactions/subscriptions, available disk space and the prepared runtime image. Local HA upgrades are explicitly unavailable. Unsupported checks appear in the original validation-warning component.

The queued development worker migrates PostgreSQL 17 to a digest-pinned PostgreSQL 18 image. To prepare images on another development host, run `node --env-file=.env scripts/prepare-upgrades.ts` from this directory. Both ordinary volumes and the block-disk adapter use a separate target data directory; disk capacity is preserved. During migration, client services stop and source database access is restricted to the administrator. Protected logical backups preserve database objects, data, role credentials, owners and grants; restore runs with session authorization and event callbacks disabled. Existing timeouts, logging configuration, pooler settings and certificate remain available. The original source database and backup are retained until project deletion. This is the development runtime adapter, not public production upgrade infrastructure or a scheduled backup service.

A failed or interrupted migration before cutover restores the original database and reconnects services. The new lineage is committed before client endpoints reopen; interrupted service activation after that point recovers the new database rather than discarding accepted writes. Progress and static, credential-free logs persist in the control plane. The original log viewer supports time filters, search, inspection, charting and CSV export through a bounded adapter for its known query templates; arbitrary analytics SQL is rejected. Upgrade log links retain timezone and subsecond precision, and exports use Openstead filenames. Upgrade-progress query failures have the original error panel and a Retry action.

Validation: both F029/F030 integration tests, 81 focused UI tests and platform/dashboard typechecks pass. The F030 test verifies eligibility, invalid-target and permission denial, interrupted-job recovery, an actual restore failure with original data preserved, successful retry, extension/custom-role preservation, certificate-validated pooler access, preserved SSL settings, post-cutover recovery without losing a new write, scoped logs and artifact cleanup. In-app browser acceptance verified the original confirmation and cancellation, failed migration and return to the healthy project, upgrade-log details/search/CSV download, retry and completion, PostgreSQL 18.7 and the latest-version state, and both original rows in Table Editor. Browser testing exposed and fixed the account feature gate, timestamp handling and export naming. The disposable browser project, runtime, rollback container, backup volumes and downloaded test exports were cleaned up. The separate F025 fixture remains intact. SSO and Stripe partner onboarding remain pending.

## F031 Database Migrations

The original migration history table, search, terminal instructions and read-only SQL side panel use Openstead branding and the platform migration API. List and detail requests support both current and legacy version-only ledgers. SQL details load only when opened; missing SQL and request failures show explicit states, with refresh/retry recovery.

`GET /v1/projects/:ref/database/migrations`, `GET /v1/projects/:ref/database/migrations/:version` and `POST /v1/projects/:ref/database/migrations` enforce current membership, organization token scope, migration read/write permissions, MFA and primary-project readiness. POST accepts `{query,name?}` and `X-Openstead-Migration-Version`. SQL runs as the restricted project owner. Each batch and its immutable checksum-bearing history entry share a transaction and advisory lock; failed batches roll back, duplicate identical versions are idempotent, and conflicting/out-of-order versions are rejected. Result rows are streamed and discarded. Request, statement count, lock and execution limits bound operations. Local HA migration writes are explicitly unavailable.

The private `packages/openstead-cli` development package implements init, link, migration new/list, and db push/dry-run. It uses environment access tokens and an explicitly trusted API origin. It checks applied-file drift and missing remote versions before executing pending files. Full public CLI distribution and other developer commands remain in the later CLI feature. The upstream internal migration schema name is preserved for protocol compatibility, without calling an upstream hosted API.

Validation: focused CLI/API integration verifies actual SQL and history, dry-run, repeat apply, atomic rollback/retry, applied-file drift, missing files, legacy history, read-only/foreign-organization/MFA denial and revoked tokens. UI tests cover lazy read-only SQL and search states. In-app browser acceptance verified the original empty-state commands, applied/failed/retried history, unchanged data after rollback, search, read-only SQL, missing-SQL messaging, reload persistence, and API-error/refresh recovery. The disposable browser project, runtime, access token and files were removed; the existing fixture remains healthy. SSO and Stripe partner onboarding remain pending.

## F032 Backups and restore

The development runtime now creates PostgreSQL logical archives and role metadata in a private local backup directory (`OPENSTEAD_BACKUP_DIR`, default `~/.local/share/openstead/backups`). Files use private permissions and SHA-256 integrity manifests. The scheduler creates a backup on the first eligible worker pass each UTC day, retries failed scheduled work conservatively, and removes artifacts after seven days. Manual backups use the original backup list and shared button primitives. Failed jobs display a failed state rather than an indefinite pending badge.

Backup list, creation, downloads, same-project restore, clone eligibility/status and restore-to-new-project endpoints enforce project membership, MFA, owner/administrator writes, organization-scoped token grants, project readiness and runtime capacity. Downloads issue a two-minute, single-use capability and recheck membership, role and MFA policy at redemption. The downloaded custom-format PostgreSQL archive can be inspected with `pg_restore`; private role metadata is not downloaded. Database backups do not contain object-storage files.

Restore builds a new database directory while retaining the previous database container. Objects restore under their original session owners. Runtime service credentials and connection policy are reconciled for the target, so cloning does not replace its credentials with the source's. A durable cutover marker precedes reopening endpoints; recovery after cutover preserves accepted writes. Pre-cutover failures retain the previous database and show the original failed-restore/retry controls. The original restore confirmation, backup rows, download controls, clone dialogs and restore-status components are reused with Openstead copy. A fresh healthy status response completes fast Openstead restores without requiring a previously observed restoring poll.

Scope: this is the local Docker adapter, not production off-host backup storage. Archives are limited to 256 MB source databases/512 MB archive files and 32 retained entries for manual creation. Backups and restores for HA clusters, cross-major restores, physical snapshots are not implemented by the F032 logical-backup adapter; F033 adds separate physical WAL recovery. Restore-to-new-project uses the existing Nano development allocation and project-capacity checks; no live billing is triggered. Production encrypted/remote storage and a production scheduler still require their own adapters.

Validation: real integration checks pass for backup creation, PostgreSQL archive download, one-time download redemption, foreign-account/read-only denial, actual data restoration, corrupt-archive recovery preserving prior data, retry, and seven-day expiry. An actual restore-to-new-project also completed against the existing fixture without modifying the source. Disposable projects and artifacts were removed. Existing backup/restore UI tests and platform/dashboard typechecks pass. In-app browser acceptance remains pending because the browser provider reported local access unavailable in this chat. SSO and Stripe partner onboarding remain pending.

F032 browser follow-up: in-app access recovered after restarting the local servers. Browser acceptance verified manual creation, the in-progress state, completed backup rows, archive download, the destructive restore confirmation and cancellation, the original clone confirmation/form and cancellation, and the completed clone in source-project history. The clone screen exposed a major-version contract mismatch: the shared parser rejected a bare PostgreSQL major version, and project responses hardcoded 17. The parser now accepts validated major-only values; project responses use the stored runtime version. A regression test reproduced the failure before the fix, and all 91 helper tests pass. The final native dashboard typecheck and platform typecheck passed after the version fix. After action-time confirmation, the destructive browser restore also passed: the original confirmation initiated the job, the completion screen appeared, Return to project reopened the dashboard, and a direct database check confirmed the post-backup test table was absent. The disposable clone, its backups, and the downloaded test archive were removed; the source project remains healthy.

## F033 Point-in-time recovery

Openstead reuses the upstream PITR route, date/time/timezone controls, review dialog and add-on panel. The local adapter supports 7-, 14- and 28-day retention at $0; it does not create a Stripe charge. The control plane separately authorizes backup reads and owner/administrator recovery writes, including current organization membership, MFA and scoped-token restrictions.

The Docker PostgreSQL adapter creates a physical `pg_basebackup`, continuously compresses WAL with a non-overwriting archive command, and copies completed segments to a private host archive every two minutes. Only copied, checksummed WAL advances the advertised recovery window. Daily replacement base backups overlap the preceding WAL archive; closed epochs expire after the configured retention period. A committed marker lets recovery prove that it reached the advertised timestamp even on an otherwise idle database.

Recovery validates the base and WAL checksums before staging a separate data directory, replays WAL to the selected second and verifies that PostgreSQL promoted the intended directory before reopening endpoints. Current runtime credentials are preserved. A failed pre-cutover restore keeps the preceding database; a completed cutover is durable across a worker restart. A successful recovery starts a fresh archival epoch on the new timeline. Major-version upgrades require disabling PITR first.

Scope: development Docker PostgreSQL only; source databases are limited to 256 MiB and each epoch archive to 2 GiB. Reaching the archive cap fails visibly rather than inventing a recovery window. HA, read replicas, external tablespaces, replication slots, subscriptions and unresolved prepared transactions are rejected. Object contents are outside database recovery. Production off-host encrypted storage, hosted billing and hosted failover require production adapters; local archive files are not a substitute for off-host disaster recovery. SSO and Stripe partner onboarding remain pending.

F033 acceptance: the in-app browser verified the original retention panel, 7/14/28-day options, saving 14 days, exact local/UTC review, cancel, approved restore, completion and Return to project, disabling PITR, and re-enabling with 28 days. Database verification confirmed the pre-target row survived while a later test row was removed. The disposable browser project, containers and archives were removed; the retained F025 project remained healthy. Automated runtime coverage exercises real WAL replay, base-directory verification, corruption rejection with the current database retained, daily rotation, expiry, MFA, read-only roles, scoped tokens and invalid recovery targets.

## F034 Data REST API

The original Data API overview, schema/table/function selectors, limits form, enable switch and generated documentation use Openstead endpoints and branding. JavaScript examples use the compatible published `@supabase/supabase-js` package with an `openstead` client and `OPENSTEAD_KEY`; the package name remains intact. Built-in integrations take precedence over marketplace listings with the same ID, so remote listings cannot replace their configuration screens.

PostgREST serves the project's tables, views and functions with database grants and row level security applied. The gateway supports GET/HEAD/POST/PUT/PATCH/DELETE, schema profile headers, range/count responses, browser CORS and RPC. OpenAPI responses advertise the public project gateway instead of the container address. Dashboard schema introspection requires current project membership and organization MFA, supports an explicitly selected exposed schema, and returns actionable disabled/unavailable states. Configuration and exposure changes invalidate generated documentation caches.

Acceptance: in-app checks verified saving row/pool limits, generated table and RPC navigation, JavaScript/Bash examples, the original API URL/enable controls, disabled documentation guidance and successful re-enable. A real PostgreSQL/PostgREST integration test covers CRUD, PUT, joins, filters, pagination/count/HEAD, anonymous and authenticated RLS isolation, denied writes, RPC, a published SDK request, schema profiles, configuration permissions, MFA, CORS and disable/re-enable. This verifies the local runtime; no hosted deployment or production billing is implied. SSO and Stripe partner onboarding remain pending.

## F035 GraphQL

The original GraphQL integration, GraphiQL editor, history, docs explorer and introspection confirmation controls are retained with Openstead branding. The local GraphQL adapter executes the upstream `pg_graphql` extension inside the project database. It does not translate GraphQL into an alternate API implementation.

Build the PostgreSQL 17 image with the pinned upstream 1.6.3 release (architecture-specific SHA-256 verification):

```sh
docker --context desktop-linux build -t openstead-local-postgres:17 apps/platform/runtime/graphql
docker --context desktop-linux build --build-arg POSTGRES_BASE=openstead-local-postgres:17 -t openstead-local-block-postgres:17 apps/platform/runtime/block-disk
```

Set `OPENSTEAD_POSTGRES_IMAGE=openstead-local-postgres:17` in the ignored local platform environment for new standard PostgreSQL 17 projects. Newly initialized projects install the extension when its binary is available. Existing Alpine projects are unchanged; they require a compatible database migration before GraphQL is available. PostgreSQL major upgrades with this extension remain blocked by the existing unsupported-extension preflight until a compatible target adapter is supplied.

The customer endpoint is `POST /project/{ref}/graphql/v1`, with a project `apikey` and optional application-user bearer token. The account-authenticated editor uses `POST /platform/projects/{ref}/api/graphql`; Openstead account sessions and application credentials stay separate. Queries use the exposed Data API schemas, database grants, RLS and a bounded transaction. Read-only organization members cannot commit mutations, organization MFA is enforced, and scoped tokens require the declared database operation permission. Disabling the Data API disables GraphQL too. Schema introspection remains opt-in through the original confirmation flow, preserving other schema comment options.

Automated acceptance covers real extension queries, anonymous RLS, service-role reads, dashboard membership, read-only mutation rejection, authorized writes, malformed queries, project-key scope, CORS, MFA, introspection and disabled API behavior. The schema comment parser/configuration tests cover preserving existing directives and malformed input. This is the local PostgreSQL 17 adapter; hosted rollout and existing-project migrations are separate operations. SSO and Stripe partner onboarding remain pending.

F035 browser acceptance: the original GraphiQL editor executed a real table query. After explicit confirmation, enabling introspection populated the original docs explorer with the generated table and its `id`/`title` fields. Disabling introspection cleared schema discovery while the same table query continued to return data. The disposable project and its runtime were cleaned up; the retained F025 project was unchanged.

## F036–F040 project Auth

The original Users, provider dialogs, custom OAuth/OIDC provider table, URL configuration, session forms, SMTP settings, email template editor/preview/reset, rate limits, CAPTCHA, password policy, and MFA screens use Openstead project services. Customer application identities live in each project's `auth` schema and its own pinned Auth runtime. They cannot sign into Openstead accounts; Openstead account tokens cannot authenticate as application users.

New local projects initialize Auth's database role, schema, migrations, restricted dashboard read policies, and `auth.uid()`, `auth.role()`, and `auth.jwt()` helpers. Public project Auth is served at `/project/{ref}/auth/v1`. Public project API keys and server-only admin keys retain separate privileges. Project user operations map to the native admin API. Owners and administrators can manage Auth; read-only members cannot write or retrieve configuration secrets. Scoped tokens enforce organization and operation boundaries. Auth lifecycle follows project pause, resume, restart, deletion and backup recovery. Existing projects without Auth initialize it on a project restart; they are not migrated merely by reading a page.

Configuration is allowlisted, encrypted with runtime secrets, serialized per project, applied by replacing the Auth container, and reconciled after interruptions. A failed apply restores the previous configuration. Secret-bearing configuration reads require an administrative role and, for scoped tokens, configuration-write permission. SMTP password entry stays masked in the original form. Configuration replacement causes a brief service interruption in this development adapter. Application sessions use hours in the dashboard and native durations in the runtime. Changes preserve users and existing refresh tokens unless the selected policy invalidates them.

Built-in social providers require the project's own registered credentials and project callback URL. Account-login provider credentials are never copied to customer projects. Native custom OAuth/OIDC provider administration is enabled, including the original SDK-based create/edit/delete controls. Third-party public JWKS/OIDC integrations resolve only public HTTPS destinations, reject private keys, verify supported asymmetric signatures, force the `authenticated` database role and stop accepting tokens after removal. Public keys are refreshed after five minutes; rotation that introduces a new key can require that interval. Claim-to-policy design remains the customer's responsibility.

SMTP is wired to the project runtime. Development defaults deliver to the local Mailpit inbox; custom SMTP uses native authenticated TLS delivery. Subjects, HTML templates, notification toggles, previews and reset use the original components. The editor explicitly reports that spam scoring is not configured rather than inventing a score. Successful SMTP handoff is not proof of inbox delivery or a bounce/complaint tracking service. Phone authentication/MFA requires an SMS provider. CAPTCHA must have a provider secret before it can be enabled. SAML SSO and Stripe partner onboarding remain pending.

Validation used a disposable project and application users. The 17-check real-service suite covers configuration injection rejection, duration conversion, create/duplicate/list/delete, banning, native TOTP enrollment/challenge/verification/removal, password policy, disabled signup, CAPTCHA rejection, custom email confirmation and redirects, invitations, session expiry, refresh revocation, application RLS and account separation, cross-account and read-only denial, scoped-token boundaries, OAuth authorization redirects, custom OAuth provider CRUD, third-party token verification/revocation and template reset. Run it only against a disposable project named `F036-F040 Browser Auth`:

```sh
OPENSTEAD_AUTH_FIXTURE=/absolute/private/fixture.json node --env-file=apps/platform/.env --test apps/platform/test/project-auth.integration.ts
```

The fixture contains a verified disposable account's `email`, `password`, `ref`, `org` and `organization_id`; do not commit it. Browser acceptance verified the original user grid/detail/ban controls, provider and custom-provider forms, site URL persistence, session settings save, SMTP sender save, template save/preview, actual invitation delivery to an isolated SMTP inbox, password policy, enhanced MFA and rate-limit saves. The original 48 focused Auth component checks and F005/F010 account-token/application regressions pass. Both platform and dashboard typechecks pass. External social-provider account sign-in, live SMS, CAPTCHA completion and production mailbox delivery were not verified with customer credentials. Hosted placement and long-term logs remain later work; F041–F045 progress is recorded below.

## F041–F045 project Auth extensions

F042 SAML SSO and Stripe partner onboarding remain pending. F041 uses the original hook picker, PostgreSQL/HTTPS sheet and confirmation controls. The hook-specific endpoint accepts only hook fields and enforces hook-write permission. PostgreSQL hooks require an application-schema, security-invoker function with one `jsonb` argument and a compatible result. The backend grants Auth execution and revokes public/client execution before enabling it. Disabling a hook does not restore public execution privileges. HTTPS destinations and signing secrets are validated; secrets remain encrypted with project configuration. External HTTPS delivery was not exercised against a customer endpoint.

F043 uses the original OAuth server and OAuth app components, backed by the native engine's client CRUD, discovery, authorization, consent, token, userinfo and grant APIs. Enabling OAuth creates an encrypted project-specific RSA signing key for OIDC ID tokens. Public JWKS exposes only public keys. Existing project API keys remain compatible, and the gateway verifies native asymmetric application tokens before forwarding equivalent signed claims to the project's Data API. Customers implement the consent page at their configured application path; the dashboard does not supply their application UI. Automated acceptance exercised a real PKCE authorization-code exchange, consent, userinfo, client updates, secret rotation and deletion. Browser acceptance verified the original app form and a persisted metadata update. Browser credential creation/rotation itself was not performed.

F044 exposes the original passkey settings form and native WebAuthn endpoints. RP domain/origins are validated, configuration is applied to the running engine, sessionless enrollment is rejected, native registration/authentication options are returned and malformed assertions fail. Password login and recovery remain available. Browser settings save passed. The native acceptance suite now verifies actual signed WebAuthn enrollment, discoverable sign-in, challenge replay rejection, origin rejection, rename, logout, email recovery and passkey removal with a test authenticator. User-operated physical browser enrollment and sign-in have also passed. Native credential last-used metadata and matching enrollment/login audit events confirmed the result, and the browser displayed success after a reload. The disposable application account, credential record, project, organization, containers, log store and local session files were then removed. The preserved F025 project remained healthy.

F045 connects the original overview, error tables, performance settings, audit settings and Auth log viewer to project data. Request/status/error-code counters retain seven days without request bodies, credentials or query strings. Signup/activity metrics use native PostgreSQL audit events, so disabling database audit writes stops those event-derived metrics. API/server request rates describe requests observed by the Openstead Auth gateway; they are not independent infrastructure telemetry. Performance settings map to native duration/pool units and reserve database connections for the other project services.

Auth logs are now streamed continuously from both native container output channels into a separate, per-project SQLite log store. They are not stored in customer PostgreSQL or the account database. WAL transactions atomically persist sanitized events and container cursors; replay uses stable event IDs to avoid duplicates. Auth container replacement drains its final logs before removal. API restarts resume from stored cursors. Pause retains logs; deleting the project purges its log store. Ingestion/storage failures are reported rather than appearing as an empty result.

The existing Auth log viewer uses the durable store for list/detail, exact counts, filters and chart buckets. Cursor pagination includes the event ID so same-timestamp bursts are not skipped. There is no 150-line preview cap. Queries have a five-second scan budget and return an actionable error if exceeded. Seven-day retention is enforced for active and paused stores. Set `OPENSTEAD_AUTH_LOG_DIR` to a persistent, private host directory; the development default is `apps/platform/.data/auth-logs`, ignored by Git. Preserve that directory when moving the host. This is single-host durability, not replicated storage or a general distributed analytics service. Docker's rotated source logs remain the recovery buffer while collection is offline; records already rotated away before ingestion cannot be reconstructed. Arbitrary Log Explorer SQL remains outside this adapter.

Acceptance retained a 360-event native request burst through two Auth container replacements. An independently confirmed API process restart preserved all stored events without replay duplicates and resumed live ingestion. The in-app browser paged through all 362 retained request events and opened a retained successful WebAuthn enrollment event. Store tests cover reopen, replay deduplication, exact counts beyond the previous preview cap, retention and same-timestamp pagination.

### User-operated passkey acceptance

The original dashboard exposes configuration, not a customer enrollment page. A development-only verification app composes the existing UI `Button`, `Admonition`, `PageHeader` and `PageContainer` components. It is served only by Vite's development middleware and is not a production route. It uses a disposable application's identity, never an Openstead account session. Prepare it against the guarded local fixture:

```sh
OPENSTEAD_AUTH_FIXTURE=/absolute/private/fixture.json pnpm --filter @openstead/platform exec node --env-file=.env scripts/prepare-passkey-check.ts
```

Open `http://localhost:8082/__openstead-passkey-check`. The user must select **Enroll passkey**, complete the browser/device prompt, then select **Sign in with passkey** and complete the next prompt. The page verifies the returned user identity before reporting success. On reload it reads credential usage from Auth, restoring completed acceptance while keeping enrollment-only credentials pending sign-in. Session setup is stored in the Git-ignored, private `apps/studio/tests/manual/passkey-session.local.json`. Remove that file and delete the disposable project after hardware acceptance. Do not use this harness with real accounts. SSO and Stripe partner onboarding remain pending.

Verification:

```sh
pnpm --filter @openstead/platform exec node --env-file=.env --test test/project-auth-extensions.test.ts test/project-auth-log-store.test.ts test/table-query-plan.test.ts
OPENSTEAD_AUTH_FIXTURE=/absolute/private/fixture.json pnpm --filter @openstead/platform exec node --env-file=.env --test test/project-auth-extensions.integration.ts
```

The integration fixture must name a disposable project `F041-F045 Browser Auth` and contain a verified local account's `email`, `password`, `ref`, `org` and `organization_id`. Never commit it. Browser acceptance also verified hook creation, passkey settings, request duration, connection allocation, real error rollups, log rows and individual log details. The preserved F025 project is not used for destructive tests.

### F046–F050: native Storage integration

F046–F049 use the original bucket, object explorer, archive/version history, lifecycle, S3 and URL signing-key components. The local provisioner builds the pinned `opensteadhq/storage` fork (see `src/project-storage-source.ts`) and starts it with imgproxy `v4.0.25`, an isolated object volume and an internal metadata database. The metadata database has no published port and keeps credentials/signing keys outside the customer database's backup/upgrade lifecycle. Runtime replacement preserves both volumes. Project deletion removes them; project pause stops the services.

Management requests enforce account membership, project roles, MFA and scoped-token permissions. Native Storage enforces object RLS, MIME/size limits, project JWT verification, signed URLs, resumable uploads and S3 signatures. Server credentials stay encrypted or in private temporary environment files. S3 secrets are returned only at creation. The project SQL owner can administer native Storage policies; application roles still require RLS policies.

F050 image transformations, HTTP cache headers/validators and measured origin response bytes are wired. Origin request counts feed the existing overview. **A global CDN is not connected:** CDN purge stays disabled in capabilities and returns an explicit unavailable response. Origin bytes are development measurements, not Stripe billable usage or CDN traffic. Hosted delivery/CDN provisioning and production billing are separate acceptance work. Database backups do not snapshot object-file volumes.

Verification commands:

```sh
OPENSTEAD_STORAGE_FIXTURE=/absolute/private/fixture.json pnpm --filter @openstead/platform exec node --env-file=.env --test test/project-storage.integration.ts
pnpm --filter @openstead/platform typecheck
```

The guarded fixture must name a disposable local project `F046-F050 Browser Storage` and contain its `ref` and the verified local account's `email` and `password`. The tests write/delete objects and policies, age disposable archived versions, exercise the real lifecycle worker and replace the Storage service. Never run them against a customer project or commit the fixture.

Browser acceptance covered original bucket creation/settings, TUS upload, version retention, previous-version restore, archive/restore, lifecycle details, S3 configuration save/restore and signing-key status. Native acceptance additionally covers S3 credential revocation, URL signing-key rotation/revocation, download options, image transformation, scoped RLS and persistence. SSO and Stripe partner onboarding remain pending.

### Building the Openstead Storage fork

Storage source is pinned to a full commit in `src/project-storage-source.ts`. Build the exact fork before creating or restarting Storage runtimes:

```sh
pnpm --filter @openstead/platform exec node --env-file=.env scripts/build-storage.ts
```

This fetches only `https://github.com/opensteadhq/storage` at the pinned revision, builds its Dockerfile, and verifies OCI source/revision labels. It uses `OPENSTEAD_DOCKER_CONTEXT` from the platform environment. It neither publishes the image nor reads production credentials. The source checkout is temporary and removed afterward; the image remains in the selected Docker engine. Runtime startup checks provenance before changing project database state, then runs the inspected immutable image ID. Missing, upstream or stale images fail with build instructions. There is no upstream-image fallback.

The fork's `openstead` branch publishes `ghcr.io/opensteadhq/storage:sha-<commit>` through `.github/workflows/openstead-image.yml`. Build/publish is distinct from deploying production Storage. Existing project files, lifecycle state and credentials remain in their own persistent volumes when the application image is replaced. The integration suite checks the running container's source/revision labels and native version endpoint, as well as all native Storage flows.

Fork acceptance verified the running image's `opensteadhq/storage` source/revision and version endpoint, all 15 native Storage integration checks, and the original browser upload, version restore, archive recovery, S3 endpoint and URL-signing-key screens. The fork's unit suite passed 5,134 tests (four skipped). Both platform and dashboard typechecks passed after repairing stale local dependency links from a removed comparison checkout. The preserved F025 project was not modified.

### F051–F055 native engine integration (acceptance in progress)

Realtime and Edge Runtime are pinned to the Openstead forks in `src/project-engine-source.ts`. Build with `node --env-file=.env scripts/build-engine.ts realtime` and `node --env-file=.env scripts/build-engine.ts edge`. Startup validates source and revision labels and uses the inspected image ID. These are development adapters; the production provisioner restriction remains enforced.

The development PostgreSQL image adds pgvector and wal2json to the existing GraphQL-capable PostgreSQL 17 image. Build `runtime/graphql` as `openstead-local-postgres:17`, then `runtime/postgres` as `openstead/project-postgres:17-vector-wal2json`. New projects enable logical replication. Analytics uses isolated RustFS, Apache Iceberg REST catalog, persistent catalog/object volumes, and a single-warehouse URL adapter. Standard Storage continues using its existing volume. Vector data lives in the project database with native Storage migrations and pgvector.

Verified native checks: analytics bucket/namespace/table create and list; vector bucket/index creation, vector insertion and similarity query; Realtime public broadcast, presence, RLS-protected private channel allow/deny, PostgreSQL INSERT delivery, configuration save/read/restore; Edge deployment, JWT enforcement, invocation, immutable versions, multipart source retrieval, original dashboard template invocation, and invalid-source rejection preserving the prior callable version. Temporary Realtime settings were restored.

Browser checks so far: analytics bucket navigation, original function list/detail, Realtime settings persistence, and the original Edge tester returning HTTP 200 with the active version response. Full create/edit/delete browser acceptance, analytics/vector wrapper integration, restart/restore acceptance, and comprehensive scoped-token/isolation checks remain outstanding. Edge logs and performance collection belong to F057 and are not implemented here. Do not mark the five features fully accepted yet. SSO and Stripe partner onboarding remain pending.

#### F051–F055 wrapper and lifecycle follow-up

Native Wrappers 0.6.4 and Vault 0.3.3 are built from `opensteadhq/wrappers` and `opensteadhq/vault`. The pinned, successful workflow artifacts are checked by repository, workflow, commit, and embedded source revision before composing the PostgreSQL 17 arm64 image:

```sh
OPENSTEAD_DOCKER_CONTEXT=desktop-linux node scripts/build-storage-wrappers.ts 51519285956 51520254963
```

Use `OPENSTEAD_POSTGRES_IMAGE=openstead/project-postgres:17-wrappers` for new standard local projects. Each project receives its own stable Vault key; restore paths retain the source key for encrypted database secrets. PostgreSQL 18, HA and block-backed images require equivalent native extension builds before exposing these integrations there.

The existing Analytics and Vector wrapper controls retain the original forms and SQL builders. The SQL broker now routes FDW/Vault operations, classifies secret-creating SELECT calls as writes, and supports native foreign-server/import statements. FDWs use the database-reachable local endpoint; signed requests preserve their original host separately from tenant routing. Vector listings include dimension and distance metric, and new-table imports follow the installed extension version.

Acceptance scripts are opt-in and hard-guarded to the disposable fixture:

```sh
OPENSTEAD_ENGINE_TEST_FIXTURE=/path/to/private-fixture.json node --env-file=.env test/project-storage-wrappers.integration.ts
OPENSTEAD_ENGINE_TEST_FIXTURE=/path/to/private-fixture.json node --env-file=.env test/project-engines.integration.ts
```

Native checks cover Analytics foreign-schema import and SQL scan, Vector foreign-schema import and persisted vector reads, scoped-token read/write separation, cross-project denial, invalid-signature rejection, failed function deployment preserving the callable version, restart data/configuration preservation, and pause/resume recovery. Edge workers must pass readiness before the project returns healthy.

In-app browser acceptance passed Realtime join/presence/broadcast/filter/listener stop, plus original Edge template creation, code editing, redeployment, HTTP 200 invocation, name save and confirmed deletion. The browser connection later became unavailable; the final Analytics/Vector wrapper UI acceptance remains pending. Non-empty Parquet append/read passed through the authenticated Iceberg/S3 gateways, followed by a native Iceberg FDW SQL scan returning the written row. All 15 standard Storage regression checks passed after the signing/TUS fixes. Do not mark the entire F051–F055 batch accepted on these partial checks. SSO and Stripe partner onboarding remain pending.

#### Analytics and Vector browser follow-up

The in-app browser verified native Vector wrapper installation, foreign-schema import, creating a three-dimensional index without metadata exclusions, generated SQL insertion of two vectors, SQL readback, and deleting the disposable index. Analytics wrapper installation and foreign-schema import also passed; the original SQL Editor returned the stored Parquet row (`id = 42`).

These checks exposed and fixed empty metadata-list validation, missing bucket identity in index responses, normalized foreign-table name lookup, non-executable vector examples, and a deletion/refetch race. Project API keys now use the persisted project creation timestamp so repeated key reads do not falsely invalidate a newly installed catalog token. Existing JWT signature and project-scope validation remains in force.

The browser tool became unavailable before visual rechecking of the final fixes and the remaining bucket/namespace controls. Those checks remain pending; this is not full browser acceptance of F051–F055. Native lifecycle and wrapper integration, focused UI tests, SQL-planner/provenance tests, and both typechecks passed. Disposable browser credentials, foreign schemas and saved SQL are cleaned separately without touching the preserved F025 project. SSO and Stripe partner onboarding remain pending.

#### F051–F055 remaining browser acceptance completed

The in-app browser completed the remaining local Analytics and Vector checks using the original components: required-name validation, bucket creation/search/navigation, native wrapper setup, namespace import, generated Vector SQL insert/readback (two rows), index deletion without a false missing-table notification, Analytics table and namespace deletion, catalog-token recovery, and bucket deletion. The earlier Parquet scan returned the persisted row. Realtime and Edge browser acceptance and native restart/pause/resume checks are documented above.

The final browser pass fixed recognition of service-role catalog keys and token selection, hosted cleanup without a direct connection string, awaiting wrapper/key cleanup before navigation, preserving provisioner-owned native wrappers, and avoiding orphan Vault entries for omitted optional encrypted fields. Both bucket deletion flows were checked against the actual PostgreSQL catalog and Storage credentials: no disposable servers, secrets or S3 credentials remained. Disposable schemas and saved queries were removed; the retained fixtures and F025 project were preserved.

This completes this batch's local browser acceptance, superseding the earlier browser-unavailable notes. It does not imply hosted deployment or F057 logs/performance acceptance. SSO and Stripe partner onboarding remain pending.

### F056 Edge Function secrets

The original secret creation form, edit sheet, digest table and delete confirmation use the Openstead project API. Custom values are encrypted with runtime configuration, returned only as SHA-256 digests, and excluded from audit payloads. Runtime-owned names cannot be overridden. Owners and administrators can manage secrets with organization MFA and scoped-token permissions enforced. Openstead runtime variables are provided alongside SDK-compatible aliases.

Updates stage replacement deployments while preserving active versions; project configuration and deployment pointers commit together after readiness checks. Failed staging removes only candidate deployments. Custom values are passed directly to the isolated worker, including multiline values, without dotenv encoding. Existing functions see additions, replacements and deletions without a customer redeploy.

Native acceptance passed reserved-name rejection, encrypted storage, digest redaction, multiline runtime injection, update/delete reconciliation and recorded invocation-duration statistics. In-app acceptance passed secret creation, editing and deletion through the original controls. Platform/dashboard typechecks and 18 existing secret UI tests passed. The disposable feature project is retained for F057–F060; SSO and Stripe partner onboarding remain pending.

F057 currently records durable invocation counts, status and elapsed time for the overview endpoint. Runtime console collection, CPU/memory measurements and the full log-query integration remain unfinished. F058–F060 are not accepted by this checkpoint.

### Local block-storage startup

Start the installed, authenticated LocalStack emulator with `DOCKER_CONTEXT=desktop-linux lstk start --type aws --persist --non-interactive`. Health must succeed at `http://127.0.0.1:4566/_localstack/health` before enabling local block-storage provisioning. The EBS API uses only that configured local endpoint. Initial service loading may take longer than a normal request, so its timeout is 30 seconds.

Build the block-disk image from `openstead/project-postgres:17-wrappers` so it retains the pinned Openstead Wrappers/Vault extensions. The PostgreSQL runtime preloads Vault on this image as it does on the non-block image. Native Storage migrations receive database schema-creation permission through their dedicated service role. These remain local development adapters, not hosted infrastructure.

### F059 native integration runtime

Build `runtime/postgres/Dockerfile.integrations` on top of the pinned Wrappers/Vault image, then build `runtime/block-disk/Dockerfile`. The new standard PostgreSQL 17 default is `openstead/project-postgres:17-integrations`. The image pins Openstead's pg_cron, pg_net and pgmq forks and preloads their background workers. Existing project containers require an explicit, volume-preserving migration; changing an image tag alone does not upgrade them. PostgreSQL 18 and HA adapters do not yet include this integration image.

Initialization grants the nonsuperuser project role access to scheduling, queues and HTTP requests. Original Cron and queue query names use the existing SQL broker, including write classification for mutating extension calls. The original database webhook enable endpoint installs the upstream trigger implementation with a dedicated non-login owner. It does not grant that owner role to customers.

Verification: `node --env-file=.env test/project-integrations-runtime.integration.ts` creates and removes its own temporary database container. It checks customer-role Cron execution, queue send/read/archive, native HTTP delivery and table-triggered webhook delivery against local LocalStack. `test/table-query-plan.test.ts` checks routing and write classification. These are native backend checks; F057–F060 browser acceptance remains outstanding. Standalone Compute and GitHub integration are not completed by this change. SSO and Stripe partner onboarding remain pending.

### F064–F065 implementation checkpoint

Project API key management now supports encrypted Openstead publishable and secret keys through the original key-management components. HTTP project gateways translate valid project-bound keys into short-lived internal credentials. Creation, metadata updates and revocation require project administration and are audited. Secret reads are masked unless explicitly revealed by an authorized account. Revocation takes effect on the next request; browser-origin requests cannot use secret keys. WebSocket key normalization, signing-key rotation and legacy-key disabling are not implemented by this checkpoint.

The service collector streams Docker logs from Postgres, PostgREST, Storage, Realtime and the pooler into per-project SQLite WAL stores. Cursors and inserts commit together, replay is deduplicated, known credentials are redacted, and ingestion prunes records older than seven days. Permanent project removal purges the stores. The original unified viewer routes single-service filters to the native collector for lists, inspection, counts and charts. Queries are bounded and collector failures produce explicit errors. General gateway logs, combined cross-service queries and the remaining pipeline/replication sources are not covered here.

Native acceptance covers API key creation, reveal, masking, REST access, browser-secret rejection, immediate revocation, native Postgres error collection, facets and unauthenticated denial. Parser tests and original viewer transport tests cover redaction, replay identity and service routing. Browser acceptance remains outstanding. F061 branching and F063 marketplace integrations remain unfinished; F062 needs a registered Openstead Vercel integration before live installation and environment synchronization can be verified. Zoho SSO and Stripe partner onboarding remain pending.

### F057–F060 implementation checkpoint

F057 now collects native Edge Runtime events into per-project SQLite WAL stores with durable Docker cursors, replay deduplication, secret redaction and seven-day query windows. Original function overview and both log-viewer transports use the Openstead API. CPU and memory samples come from native worker shutdown events; they are worker-lifetime measurements, not per-request CPU attribution. Queries exceeding the bounded scan return an explicit error.

F058 connects the original Compute components to local development runtimes. Upload capabilities are single-use and account/project bound. The repository CLI (`node apps/platform/scripts/compute.ts`) scaffolds, uploads, deploys, lists, reads logs and deletes instances. Deno uses the pinned Openstead Edge Runtime; Node and Dockerfile deployments are also supported. Rolling deployments preserve the prior generation on failure. Containers enforce CPU/memory limits, readonly filesystems and restricted networking. Private instances have no public proxy. Deployments are owner/admin only and enforce an aggregate local memory reservation including rolling overlap. Production deployments remain explicitly unavailable until a hosted Compute provisioner exists.

F059 retains the native integration image described above, with mutating Cron calls classified as writes and queue exposure executed through the nonsuperuser SQL broker. Third-party wrapper services still require their own credentials.

F060 adds separate GitHub App integration configuration, one-time account-bound OAuth state, encrypted credentials, installation-scoped repository access, branch/config reads, project connection/disconnection, signed webhook validation and delivery deduplication. Configure `OPENSTEAD_GITHUB_CLIENT_ID`, `OPENSTEAD_GITHUB_CLIENT_SECRET`, `OPENSTEAD_GITHUB_APP_SLUG` and `OPENSTEAD_GITHUB_WEBHOOK_SECRET` in the ignored platform environment. Register the SITE_URL callback `/integrations/github/authorize`; deliver webhooks to `/integrations/github/webhook`. Account GitHub sign-in credentials are not assumed to belong to this App. Production sync and preview branching are F061 capabilities and remain disabled.

Verification at this checkpoint: platform and dashboard typechecks passed; 27 focused original-component/transport tests and 15 platform unit tests passed. Native Edge monitoring, Compute deployment (Deno/Node/Dockerfile), CLI deployment/cleanup, and the GitHub contract suite passed. GitHub tests use a simulated provider transport and do not establish live App acceptance. The wider platform suite encountered the existing two-project local capacity limit; it is not fully green. Browser automation was unavailable, so F057–F060 browser acceptance and live GitHub setup remain pending. The existing Openstead Cloud App is not installed on opensteadhq, and integration credentials are not configured locally. SSO and Stripe partner onboarding remain pending.

#### F056–F060 browser follow-up

The in-app browser verified encrypted secret creation/digest-only display and deletion; original Edge editor deployment, tester HTTP 200, log list/inspection and overview invocation/CPU/memory samples; original Compute deploy instructions, CLI deployment, active instance details, public HTTP response and all three log streams; integration catalog loading, Cron creation and successful scheduled execution, queue creation/message persistence, and original delete controls for the disposable function, secret, Cron job and queue. Vault navigation and its empty secret list loaded. This is local acceptance, not hosted provisioning or acceptance of every external provider integration.

Browser checks fixed the missing Compute feature flag, an unconfigured upstream marketplace client blocking native integrations, open-ended Compute log ranges producing validation errors, and deletion of functions with already-removed historical deployment containers. OAuth callbacks now avoid duplicate one-time-code exchange during effect replay and show an exit for denied/incomplete authorization. Compute instance limits match the local runtime and image/CLI labels match the Openstead adapter. Attribution to upstream extension authors is retained.

The existing Openstead Cloud GitHub App now has the localhost callback registered and is installed on the selected opensteadhq/openstead-platform repository. The App's pre-existing post-install URL points to an unavailable legacy domain; it was not repointed globally during local testing. The integration still requires its client secret before live OAuth and repository connection acceptance can finish. Signed webhook contract checks include repository renames, repository removal and installation deletion, using a simulated GitHub transport. Live webhook delivery still needs a reachable configured receiver. Zoho SSO and Stripe partner onboarding remain pending.

#### F060 live OAuth and repository acceptance

Live GitHub OAuth completed in Brave using the existing Openstead Cloud App and its locally configured secret. The popup returned to the registered localhost callback and closed after successful exchange. The original repository chooser listed the installed opensteadhq/openstead-platform repository; enabling its connection succeeded after adding the missing GitHub connection entitlement. The API then verified live repository access, connection persistence, disconnect and reconnect on the disposable feature project. The local connection is retained. No provider credential is committed.

The connection form now explains a missing organization entitlement. Its existing branch-permission tests explicitly provide the capabilities response. Branch listing no longer silently truncates after 1,000 inherited branches; the bounded larger scan reports an error rather than partial success at its limit. Browser access was withdrawn after the successful connection toast, so final disconnect/reconnect acceptance used the API rather than visual controls. Live external webhook delivery and F061 production/preview synchronization are separate and remain unverified/disabled. Zoho SSO and Stripe partner onboarding remain pending.

### F062 Vercel integration checkpoint

The original Vercel installation, project chooser and connection settings now use Openstead integration routes. Installation is organization-admin and MFA guarded; provider tokens are short-lived and never returned to the dashboard. Environment sync sends only the project URL and a dedicated publishable key. Disconnect revokes that key and removes this integration's owned variables. Synced prefixes cannot change without disconnecting first. Signed uninstall deliveries are deduplicated and revoke connection keys.

The unlisted Openstead Vercel integration was registered and installed on one selected Vercel project. Live OAuth, repository project listing and connection persistence passed in Brave. The integration uses its registered localhost callback. Credentials remain in the ignored local environment. Live environment synchronization and webhook delivery require a publicly reachable project gateway and webhook receiver; neither is claimed complete. Contract acceptance covers public-gateway sync with simulated provider HTTP, localhost rejection, key cleanup, authentication and signed uninstall replay. F061 branching, F063 marketplaces, signing-key rotation and broader F065 source coverage remain unfinished. Zoho SSO and Stripe partner onboarding remain pending.

### F065 project-wide function logs and facet correctness

The native service viewer now reads project-wide Edge Function invocation and runtime events from the existing durable stores, preserving function identity. Source facets exclude their own source selection, matching the original viewer. Multiple positive values within one dimension are combined with OR; dimensions and exclusions remain conjunctive. Native rows retain metadata for detail inspection and do not invent HTTP 200 statuses for database messages. The original attributes query uses the native inspection endpoint in Openstead routing mode.

Native runtime acceptance covers successful and failed requests, console output, resource metrics, project-wide function reads, source-facet discovery and disposable function cleanup. Original viewer transport tests cover routing, metadata and attributes. Browser checks reached source selection and rendered database log details without the unsupported SQL error. This checkpoint does not complete F061 branching, F063 provider marketplaces, F064 signing-key lifecycle, or all F065 sources.

### F064 signing-key lifecycle and legacy API-key controls

The original JWT Keys screen now has a platform API for asymmetric standby/current/previous/revoked keys. ES256, RS256 and EdDSA keys are generated server-side; imported asymmetric private keys must pass a signing/verification proof. Private key material remains encrypted in runtime secrets and never appears in management responses. Organization administration and enforced MFA guard writes. Rotation retains previously used keys until explicit revocation; active keys cannot be revoked or deleted. The Auth signing configuration, native Storage trust and the pinned Openstead Realtime fork receive the same verification set. REST and Functions verify asymmetric application tokens against project-bound issuer/audience claims.

Rollouts have a durable reconciliation record committed with desired runtime state. Failed rollouts restore the previous configuration; interrupted rollouts are retried by the server worker. Original legacy API-key controls now persist enable/disable state, reject disabled static JWT API keys at HTTP and Realtime handshakes, and disconnect registered legacy Realtime sockets. Opaque HTTP keys remain usable.

Native acceptance covers actual Auth password sign-in issuance, REST and Storage access, Realtime channel authorization, public JWKS, standby creation, rotation grace, revocation and deletion. Separate native checks cover durable recovery, legacy disable/re-enable and active socket disconnection. Disposable users/keys are removed and the original fixture signing configuration restored. The original page and standby-key dialog were inspected in the in-app browser; mutations were exercised through native API acceptance. Full opaque-key support inside Realtime protocol messages and legacy signing-secret rotation remain outside this checkpoint. F061 branching, F062 public deployment/env-sync acceptance and F063 provider marketplace onboarding are still outstanding. Zoho SSO and Stripe partner onboarding remain pending.

### Marketplace catalog and opaque Realtime gateway

Openstead now serves its own published integration catalog and categories to the original integration components. GitHub and Vercel entries appear when configured. Operator-reviewed partner manifests link registered OAuth apps; drafts stay private. Install status tracks pending, expired, authorized and revoked grants. Existing organization consent and PKCE token exchange enforce access. Publish manifests using `scripts/marketplace.ts`; no third-party partner registration or cloud marketplace agreement is implied by a local listing.

The Realtime gateway now translates opaque project keys in handshake parameters and JSON protocol payloads, rejects browser secret keys, bounds message size/backpressure and authorization lifetime, and disconnects revoked-key sockets. Native acceptance verifies two-client broadcast, join authorization, revocation/reconnect denial and server/browser boundaries against the Openstead Realtime fork. Gateway events persist without credential query strings; raw service logs redact JWT and opaque-key patterns.

Marketplace native acceptance verifies draft/public visibility, pending expiry, actual OAuth consent/PKCE exchange, organization isolation and revocation. Disposable apps/listings are cleaned up. Browser catalog acceptance remains outstanding. F061 branching, public Vercel sync/webhooks, external cloud marketplace registration and remaining log-source coverage remain incomplete. Zoho SSO and Stripe partner onboarding remain pending.

### F061 dashboard database branch lifecycle

The original branch list, create dialog, merge-request review, reset confirmation and deletion confirmation now use Openstead's branch API. Creation reserves an isolated runtime and branch metadata atomically. Root project lists exclude preview runtimes. Default clones include user schemas and migration history without production rows; an explicit data clone also includes rows. Managed service schemas and extension-owned objects remain under their own runtime initialization.

Schema review uses the pinned upstream comparison image `supabase/migra@sha256:56fad6eaa05c408c8db8bd9cb042e12c818c74eb8a82bd57f13fa2a5ac2feb25`. Install this image on the development Docker context before using comparison. Database credentials reach it through a private temporary mount, which is removed after comparison. Merge applies the live schema diff transactionally, preserves main data, records migration history on both databases and rejects main-schema drift. Reset restores main's schema and migration ledger, clears branch rows without cascading into managed tables, and updates the baseline. Branch deletion waits for the runtime cleanup worker and removes branch metadata only when cleanup succeeds. Main project deletion is blocked while preview branches exist.

Acceptance: six native runtime tests cover schema-only cloning, metadata, reset/history, merge/repeated merge, drift, rollback and readonly enforcement. A dump regression test preserves multiline SQL literals. Platform and dashboard typechecks pass. In-app browser acceptance covers create, reset, merge request/diff, two merges, success/empty states, and deletion with the original components. Disposable fixtures are cleaned up; existing projects are preserved.

This is the development database lifecycle, with the development provisioner's capacity and snapshot bounds. GitHub production sync, Edge Function merge/deployment and production provisioning remain separate work. Zoho SSO and Stripe partner onboarding remain pending.

### Automatic GitHub preview branches

Connections can opt into `new_branch_per_pr`. Signed same-repository PR events targeting the connected default branch enqueue durable jobs. Fork PRs are excluded. The worker creates an isolated preview, waits for readiness, checks the current immutable head commit, and applies ordered SQL files from the configured working directory's `supabase/migrations`. Existing migration checksums must match. SQL and migration entries commit together. Later PR updates reuse the preview and preserve its rows. Close events remove only previews owned by that integration and PR. New events supersede pending older work; duplicate deliveries do not duplicate jobs. Failed jobs retain bounded attempts and a credential-free error. Project capacity and administrator access checks still apply. MFA-enforced organizations currently require a separately designed unattended authorization flow; their jobs fail closed.

Runtime acceptance used disposable projects and simulated GitHub provider responses to verify PR create, update/data preservation, migration history and close/runtime cleanup. Signed webhook acceptance verified queue insertion, duplicate deliveries and supersession. Event unit tests and disconnected-integration retry tests pass. This is not a claim of a live external GitHub PR test. A public, reachable signed-webhook endpoint and the GitHub App's PR subscription are required for external delivery. Production push deployment remains disabled. Migration rebase is available through the original branch push action and has separate runtime acceptance.

### F072–F076 Explorer and direct billing

Explorer notebooks use the original dashboard editor and the project content store. Markdown,
database and log cells are validated; server cell IDs cannot be assigned from another notebook.
Organization owners can save or revoke AI context consent through the existing controls. Assistant
execution retains the original authenticated tool/approval pipeline and needs a separately configured
AI provider credential. No provider credential is supplied by this implementation.

Direct organization billing uses Stripe and the original subscription, payment, credits and address
components. Configure these only in ignored environment files:

- Platform: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`,
  `STRIPE_CREDIT_TAX_CODE`, `STRIPE_WEBHOOK_SECRET`, and production `HCAPTCHA_SECRET_KEY`.
- Dashboard: `NEXT_PUBLIC_STRIPE_PUBLIC_KEY`, production `NEXT_PUBLIC_HCAPTCHA_SITE_KEY`.
- Production webhook: `POST /platform/stripe/webhook`; subscribe to subscription created/updated/
  deleted, invoice paid/payment_failed, payment_intent.succeeded and charge.refunded.

Use price IDs for active monthly USD licensed prices in the same Stripe account as both keys.
The production backend rejects test credentials. Never commit keys or customer payment details.
The development captcha exception requires a development build and a loopback site URL; billing
setup and credit attempts remain rate-limited. Production fails closed without captcha configuration.

Subscription changes are serialized per organization. Upgrades use pending payment confirmation;
downgrades take effect at the next billing period through a schedule, and cancellation preserves
service until period end. Payment methods and invoices are checked against the organization's
customer. Credit purchases require a UUID idempotency key, apply credit only after payment succeeds,
record an immutable provider balance entry and reconcile duplicate webhooks. Credit refunds reverse
credits and reconcile the associated tax transaction for full refunds. Partial refunds initiated outside
the application need tax review. Purchase credit codes are stored as hashes and redeemed under a row lock.

Operators can issue a reusable public credit code from a trusted machine with
access to the control-plane database. Run `node scripts/issue-credit-code.ts
2500 --public` from `apps/platform` with `DATABASE_URL` set through a private
environment to issue a $25 code with no expiration or organization binding.
Each account can redeem it once across all organizations, and each organization
can receive it once across all accounts. There is no overall redemption cap.
For a legacy one-time code, use `AMOUNT_CENTS EXPIRES_AT [ORGANIZATION_SLUG]`.
The command prints the plaintext code once; the database stores only its SHA-256
hash. Keep command output out of logs and shell transcripts. Public codes can
create unlimited credit liability, so choose the amount and distribution deliberately.

Acceptance commands (non-production fixtures only):

```sh
node --env-file=.env test/explorer-notebook.integration.mjs
node --env-file=.env test/billing.integration.mjs
```

The billing integration test mocks Stripe writes and rejects unexpected external requests. It covers
consent persistence, profile dry-run/save, country/tax validation, payment/invoice ownership, upgrade,
spend-cap state, scheduled cancellation, credit retry/ledger/refund and signed duplicate webhooks.
Live account/catalog/tax reads and the original browser payment forms have separate acceptance checks;
a successful live charge, recurring invoice/dunning cycle and externally reachable webhook delivery
are not established by these local tests. Plan spend-cap state is persisted; per-service quota enforcement
and additional recipient invoice-email delivery require the production usage/mail workers.

F071 warehouse, live GitHub webhooks, Vercel, Zoho SSO and Stripe partner onboarding remain deferred.

## Quota and email workers

See [WORKERS.md](WORKERS.md) for quota coverage, retry behavior, production configuration, operator commands, verification, and remaining production boundaries.
