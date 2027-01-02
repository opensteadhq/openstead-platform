# Production control/runtime split

This configuration separates the internet-facing dashboard/account API from the machine that owns project containers. No Docker socket or daemon is exposed to Render. Existing account and project permission checks remain on the runtime; the transport token is an additional service boundary, not a substitute for user authorization.

## Deployment units

1. Build the dashboard from the monorepo root with `apps/studio/Dockerfile`. Set public `NEXT_PUBLIC_*` build arguments to production HTTPS URLs. Runtime secrets are injected by the platform and are not copied from dotenv files. Production runs the compiled Nitro server directly.
2. Build the API from the monorepo root with `apps/platform/Dockerfile`. Use `control.env.example` as a variable-name template, replacing every placeholder. The service listens on `0.0.0.0:$PORT` and exposes `/health`. The Docker image does not include a Docker client or socket.
3. Install Node 26 and the packaged API on a dedicated Linux runtime host with Docker Engine and cgroup v2. This service owns the host-local runtime ports and must not be run from a remote Docker context. Preserve the `/opt/openstead/apps/platform` layout and the two shared billing constant files under `/opt/openstead/apps/studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/`. The production API Dockerfile shows the exact packaging layout.
4. Install the reviewed fork images on the runtime host. Database and Auth images must use `ghcr.io/opensteadhq/...@sha256:<digest>`. Storage, Realtime and Edge images additionally use the repository's existing pinned-source validators. Publish/build the actual digests before starting the runtime; never substitute `latest`.
5. Create an `openstead` OS account and operator-owned `/etc/openstead/runtime.env` with mode 0600. Docker-group access is host-administrator access; do not grant it to tenants. Create persistent `/var/lib/openstead/{functions,auth-logs,edge-logs,service-logs,pipeline-usage,backups}`, owned by the runtime account with mode 0700. Use the provided systemd unit after verifying the installed Node path. Temporary credential files are shared with the local Docker engine, so the controller runs on the host rather than inside a remote container.
6. Terminate TLS at the runtime using an operator-configured reverse proxy such as the example Caddy configuration. Forward HTTP and WebSocket upgrades. Restrict ingress to the control plane where your network supports it; always retain application token validation. Never disable certificate verification or expose Docker TCP ports.
7. Give control and runtime the same account database, Auth issuer, account JWT/encryption secret, public API origin and random runtime transport token. Render services can use the account database's internal URL; the AWS runtime requires its external URL with verified TLS and an IP allowlist restricted to the runtime host's Elastic IP. Keep account Auth separate from project Auth. Runtime region settings describe the actual host location; they do not allocate infrastructure in a region by themselves.
8. Set the control plane's runtime origin to the TLS hostname, then verify `/health`, anonymous rejection, signed-in project discovery, cross-account denial, project creation, service routing and Realtime before opening registration to customers.

## Runtime behavior

- `standalone` remains the development default.
- `control` forwards project HTTP requests and Realtime WebSockets to the configured runtime over TLS, preserving user credentials. Failed transport returns an explicit unavailable response; it never falls back to running Docker on Render.
- `runtime` rejects missing/invalid service tokens, restricts its HTTP surface to project routes, and applies the existing endpoint authentication and membership checks afterward.
- `host` provisioning is allowed only in a production Linux runtime process with a local Docker context, immutable database/Auth images, a real region identifier and explicit persistent directories. Kernel memory, PID, CPU and seccomp capabilities are checked before serving.
- Project Auth issuers, OAuth callbacks, Storage signed URLs and backup download URLs use `OPENSTEAD_PUBLIC_API_URL` instead of development localhost addresses.
- Runtime lifecycle, project logs, metrics, quota sampling and pipeline jobs belong to the runtime process. Account email, account maintenance and platform event delivery belong to the control process. Run one runtime controller for this host; this is not a multi-host scheduler.

## Limits that remain explicit

This is a single dedicated host adapter, not automatic VM purchasing, multi-region placement, production block-disk resizing or production HA. Those require real provider allocation, quotas, disks, billing and failover acceptance. The local LocalStack and Multigres adapters remain prohibited in production. With block storage disabled, projects use persistent Docker volumes; do not advertise managed block-disk resizing or HA.

Do not remove the production gates to work around missing configuration. A host capacity limit does not replace a monetary budget. Verify backups, host reboot/data preservation, monitoring, firewall rules, disk exhaustion handling and project isolation on the actual production host before public launch. Direct PostgreSQL endpoints are still host-local; an external TLS database ingress is a separate release requirement. Project networks retain the existing restricted egress configuration. Configure and verify an isolated egress gateway for provider OAuth, SMTP and external connectors on the real host before enabling those customer flows. No real cloud resources or credentials are created by these files.

Rotating `AUTH_JWT_SECRET` against an existing database requires coordinated decryption/re-encryption of runtime and drain credentials. Start with a fresh production database or perform a reviewed key migration. Changing the public API origin changes project Auth issuers; existing project tokens require a coordinated rollout.

## Managed project email and object storage

Set the `OPENSTEAD_PROJECT_SMTP_*` and `OPENSTEAD_R2_*` runtime variables together with the existing account-mail configuration. They are separate settings: account SMTP does not configure customer Auth. Managed customer email uses Resend with STARTTLS on port 587 and preserves email confirmation. Its shared-provider limit is at most 30 emails per project per hour and at least 60 seconds between recipient requests; tighter customer limits remain effective. Customer application redirects are configured through each project's Auth site URL settings.

Install the pinned `SERVICE_EGRESS_IMAGE` from `project-service-egress.ts` before starting the runtime. Each project receives an unprivileged TCP gateway with no published host ports. Project services remain on their existing network without IP masquerading. Only the gateway joins the outbound network, and it forwards TLS only to the configured R2 and public API hosts, plus SMTP to Resend. TLS is passed through, so the original service clients retain certificate verification. This does not enable arbitrary external OAuth or connector destinations.

Primary Storage objects use the private R2 bucket with project-qualified object keys. Storage REST, signed URLs, and customer S3 credentials continue to use the public project gateway. Customer-facing S3 credentials are distinct from the operator's R2 credentials. The latter remain confined to the host configuration and trusted Storage service. Standard project deletion removes only that project's object-key prefix from R2. Advanced analytics warehouse data is separate from primary object storage.

For a deployment containing existing file-backed objects, migrate and verify those bytes before replacing its Storage backend; changing the environment does not migrate old files. Verify a new disposable project first: signup email delivery and confirmation, authenticated and signed file operations, direct R2 byte equality, cross-project denial, restart persistence, and project deletion cleanup. Keep bucket public access disabled.

### Default project hostnames

Set `OPENSTEAD_PROJECT_DOMAIN=ostead.click` on the runtime and control services after the wildcard origin is ready. The control service continues to serve the management API. Send wildcard traffic to the runtime's HTTPS ingress with the original Host header and unmodified path. The runtime resolves the 20-character project reference from that hostname and accepts project service paths only. Publish a wildcard DNS record to the runtime. Use a DNS-only record for direct HTTPS, or use Full (strict) TLS when proxying through Cloudflare. The ingress needs a renewable wildcard certificate for the same name.

Before advertising the domain, verify Auth, REST, GraphQL, Storage signed URLs and uploads, Edge Function invocation, and Realtime using a disposable project. The existing path-based endpoints stay available. Existing Auth token issuers and built-in OAuth provider callback URLs stay valid. Studio shows the callback URL that providers should register.

### Free project inactivity

Enable `OPENSTEAD_FREE_PROJECT_AUTO_PAUSE=true` on the runtime. A Free project receives a warning after six days of inactivity. It can pause after seven days of inactivity and at least 24 hours after the account mail worker delivers that warning. A successful project request, a SQL Editor query, or observed PostgreSQL activity resets the window. Missing database telemetry or failed warning delivery leaves the project running. Paid plans are excluded. Owners and administrators can resume from the dashboard, which starts a new inactivity window.

### Vercel external integration

Register Openstead as a connectable account integration in Vercel. For production, use the following settings.

| Setting | Value |
| --- | --- |
| Website | `https://openstead.tech` |
| Redirect URL | `https://app.openstead.tech/integrations/vercel/install` |
| Webhook URL | `https://api.openstead.tech/integrations/vercel/webhook` |
| Webhook event | `integration-configuration.removed` |

Set `OPENSTEAD_VERCEL_CLIENT_ID` and `OPENSTEAD_VERCEL_CLIENT_SECRET` on the production control API using the credentials from the Vercel integration. Keep the secret in the service environment. The integration needs access to list and read selected Vercel projects and manage their environment variables.

After configuring the credentials, test installation with a disposable Vercel project. Link it to an Openstead project, verify the selected environment targets receive the expected Openstead configuration, then uninstall and verify the connection is removed. The public website URL is the listing's homepage. The Studio redirect URL handles installation.

### Azure runtime release synchronization

The host runs openstead-sync.timer every two minutes. It accepts a healthy
api.openstead.io/health revision only when it matches the public openstead
branch tip. It reads GitHub over HTTPS without a deployment credential.
The host starts from its recorded baseline. It applies subsequent platform
source deltas and preserves existing host-specific changes outside the patch.
This does not establish byte-for-byte parity with a fresh checkout.

The timer runs /usr/local/sbin/openstead-sync, installed separately from
sync-runtime.sh. Changes to this installer, the systemd units and the runtime
environment require explicit host administration. The runtime service loads
/var/lib/openstead-release/revision.env through its 90-release.conf drop-in.
The current file in that directory records the latest processed commit.
A release without runtime changes advances current without restarting Node.
The runtime health revision identifies the last code release actually loaded.

Check systemctl status openstead-sync.timer and journalctl -u openstead-sync.
Conflicts, unsupported paths, dependency and runtime asset changes require
manual review. Keep the timer stopped during manual reconciliation. Verify
the baseline before advancing current and re-enable the timer afterward.
A failed startup restores the previous source and revision environment.
Database migrations and external effects require their own recovery plan.
