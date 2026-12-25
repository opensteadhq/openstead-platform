# F077–F081 verification record

This change reuses the upstream dashboard and docs components, with Openstead-owned APIs, branding and fork compatibility. The local acceptance results below are distinct from production deployment checks.

## Implemented and checked

- F077: existing organization usage totals, daily dimensions, date/project filtering and tenant isolation exercised against real local data. Corrected per-project database-size quantities to bytes, as required by the original component. Usage page and project selector were opened in the in-app browser.
- F078: durable support tickets, feedback, satisfaction, private attachment upload/download, 15-minute signed links, per-user quotas, receipt delivery queue, notification persistence, organization membership scoping, and seen/archive status. Original support form submitted successfully with an attachment in the browser. Upload quotas serialize concurrent requests; attachment retention is 30 days.
- F079: original docs app serves under `/docs`, with Openstead navigation, metadata, logo, neutral favicon and fork-based onboarding commands. File-backed guide search avoids a dependency on a hosted upstream search database. The original Openstead-branded search dialog opened and returned indexed guide results in the in-app browser. Search has a 15-second request timeout and surfaces HTTP failures. The Row Level Security guide was subsequently opened and its article and navigation verified in the in-app browser. Local `/docs` requests redirect to the original docs development server on port 3001, keeping Next assets and HMR together. Production uses the configured same-site reverse proxy and still requires deployment verification.
- F080: original shell branding retained; corrected fallback support email and stale/deleted last-organization navigation. Unsupported support-access grants are hidden unless explicitly configured. Account API status probes cover the account database and account Auth, not all project runtimes.
- F081: built `opensteadhq/openstead-js`, exercised Auth admin listing, Storage bucket listing and Data API discovery against an existing local runtime. Adapted management discovery IDs and CLI/PAT validation for `opensteadhq/studio-cli`; verified its organization/project list commands with a temporary expiring token, deleted afterward. CLI help and binary alias use Openstead; upstream package/config identifiers remain compatible.

## Validation

- Platform experience tests: 5 passing, including attachment authorization/expiry, support isolation, notification lifecycle, historical usage dimensions and byte-unit regression.
- Original dashboard support/disk-usage component tests: 35 passing.
- Original docs/search/sidebar tests: 75 passing.
- CLI authentication tests: 69 passing; token/root-description tests: 12 passing.
- Platform, dashboard, docs and CLI typechecks passed. CLI lint passed after applying the upstream Effect toolchain patch.

## Remaining acceptance work

- Verify the deployed production same-origin docs proxy. Local notification-panel browser checks passed: warning list, detail/message/action, read status and archive removal.
- Generate and verify all reference API/SDK pages and audit inherited guide examples for Openstead-specific endpoints and availability. Inherited technical prose is not a certification of every hosted feature.
- Production release publication and additional OS/architecture artifacts remain release operations. The Linux artifact workflow builds the binary and Node shim, smoke-checks help/version, packages a tarball, verifies SHA-256 and uploads it; it does not publish an npm package or silently tag a release.
- Production support inbox routing and operator handling require `OPENSTEAD_SUPPORT_INBOX`. Receipt delivery uses the existing mail worker. Signed attachment links expire after 15 minutes; operators must request fresh links when needed.
- Production same-site docs requires a deployed original docs app and `OPENSTEAD_DOCS_ORIGIN` at dashboard build time. `OPENSTEAD_PUBLIC_API_URL` can override the public origin used in support attachment links. Do not use localhost origins in production.

Live GitHub webhooks, Vercel, Zoho SSO, Stripe partner onboarding and F071 warehouse remain deferred.

## CLI lifecycle follow-up

The actual compiled fork binary passed login with a temporary token in an isolated credential home, project discovery using the stored credential, logout and rejection after logout. The token and home were removed afterward.

A disposable workspace on separate ports passed initialization, local database startup/health, migration creation/application/history, reverting the second migration to the first, and TypeScript generation containing the real test table. The original CLI lifecycle tests passed 175 checks. Additional notifier/login checks passed 136, reference resolution checks passed 43, generated-contract checks passed 5, type generation checks passed 177, and deletion checks passed 15.

Live function deployment, authenticated invocation through our forked Edge Runtime and CLI deletion all passed for the disposable `f081-lifecycle` function. Compatibility fixes accept Openstead hexadecimal project IDs, preserve original API validators for unrelated values, and accept successful HTTP 204 deletes. Runtime integration removes the deprecated bundle import-map flag and supplies the user worker import map as a filesystem path.

The standalone binary and Node shim built locally; help reports Openstead. CLI typecheck and targeted lint passed. The release notifier now reads our own fork's releases. The first pushed Linux artifact workflow completed successfully, including setup, binary/shim build, smoke checks, SHA-256 verification and artifact upload: https://github.com/opensteadhq/studio-cli/actions/runs/51745817385. The local macOS ARM64 tarball also passed SHA-256 verification.

Mobile acceptance: the original Usage page and organization navigation menu were verified at a 390 × 844 viewport in the in-app browser; the viewport was restored afterward. The disposable function, account token, notification and local database were removed without changing preserved projects.
