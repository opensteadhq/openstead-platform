# F077–F081 verification record

This change reuses the upstream dashboard and docs components. It adds Openstead-owned APIs and branding; it does not certify every item in these five inventory rows as complete.

## Implemented and checked

- F077: existing organization usage totals, daily dimensions, date/project filtering and tenant isolation exercised against real local data. Corrected per-project database-size quantities to bytes, as required by the original component. Usage page and project selector were opened in the in-app browser.
- F078: durable support tickets, feedback, satisfaction, private attachment upload/download, 15-minute signed links, per-user quotas, receipt delivery queue, notification persistence, organization membership scoping, and seen/archive status. Original support form submitted successfully with an attachment in the browser. Upload quotas serialize concurrent requests; attachment retention is 30 days.
- F079: original docs app serves under `/docs`, with Openstead navigation, metadata, logo, neutral favicon and fork-based onboarding commands. File-backed guide search avoids a dependency on a hosted upstream search database. The original Openstead-branded search dialog opened and returned indexed guide results in the in-app browser. Search has a 15-second request timeout and surfaces HTTP failures. Guide selection was exercised; final navigation still needed a separate cold compilation. Local `/docs` requests redirect to the original docs development server on port 3001, keeping Next assets and HMR together. Production uses the configured same-site reverse proxy and still requires deployment verification.
- F080: original shell branding retained; corrected fallback support email and stale/deleted last-organization navigation. Unsupported support-access grants are hidden unless explicitly configured. Account API status probes cover the account database and account Auth, not all project runtimes.
- F081: built `opensteadhq/openstead-js`, exercised Auth admin listing, Storage bucket listing and Data API discovery against an existing local runtime. Adapted management discovery IDs and CLI/PAT validation for `opensteadhq/studio-cli`; verified its organization/project list commands with a temporary expiring token, deleted afterward. CLI help and binary alias use Openstead; upstream package/config identifiers remain compatible.

## Validation

- Platform experience tests: 5 passing, including attachment authorization/expiry, support isolation, notification lifecycle, historical usage dimensions and byte-unit regression.
- Original dashboard support/disk-usage component tests: 35 passing.
- Original docs/search/sidebar tests: 75 passing.
- CLI authentication tests: 69 passing; token/root-description tests: 12 passing.
- Platform, dashboard, docs and CLI typechecks passed. CLI lint passed after applying the upstream Effect toolchain patch.

## Remaining acceptance work

- Complete production same-origin docs and notification-panel browser checks. HTTP 200 alone is not a browser-flow pass.
- Generate and verify all reference API/SDK pages and audit inherited guide examples for Openstead-specific endpoints and availability. Inherited technical prose is not a certification of every hosted feature.
- Verify CLI login, local runtime start, migrations, deploy and generated types end to end against Openstead, and configure a release artifact pipeline. Discovery/read checks do not establish full command compatibility.
- Production support inbox routing and operator handling require `OPENSTEAD_SUPPORT_INBOX`. Receipt delivery uses the existing mail worker. Signed attachment links expire after 15 minutes; operators must request fresh links when needed.
- Production same-site docs requires a deployed original docs app and `OPENSTEAD_DOCS_ORIGIN` at dashboard build time. `OPENSTEAD_PUBLIC_API_URL` can override the public origin used in support attachment links. Do not use localhost origins in production.

Live GitHub webhooks, Vercel, Zoho SSO, Stripe partner onboarding and F071 warehouse remain deferred.
