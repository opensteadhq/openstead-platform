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
