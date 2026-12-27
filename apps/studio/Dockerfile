# To be run in the root of the turbo monorepo
# NOTE: It's highly recommended to use the new builder, Buildkit. https://docs.docker.com/build/buildkit/
## USAGE:
# Build:        docker build . -f apps/studio/Dockerfile --target production -t studio:latest
# Run:          docker run -p 3000:3000 supabase/studio
# Deploy:       docker push supabase/studio:latest
# Clean build:
#    docker builder prune
#    docker build . -f apps/studio/Dockerfile --target production -t studio:latest --no-cache

FROM node:26-bookworm AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN npm install -g pnpm@12.21.0

WORKDIR /app

# Install dev dependencies (only if needed)
FROM base AS deps
COPY . .

# The production stage copies only the self-contained build output, so the
# install cache never reaches the final image.
# Preserve aliased TypeScript snapshots that Turbo's pruned lockfile omits.
RUN pnpm install --frozen-lockfile --filter studio... --config.allowUnusedPatches=true

# dev contains dependencies and source code not compiled
FROM deps AS dev
ENTRYPOINT ["docker-entrypoint.sh"]
EXPOSE 8082
CMD ["pnpm", "dev:studio"]

# Compile TanStack Start (Vite + Nitro)
FROM dev AS build
ARG NEXT_PUBLIC_COMMIT_SHA
ARG NEXT_PUBLIC_IS_PLATFORM=true
ARG NEXT_PUBLIC_ENVIRONMENT=production
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_GOTRUE_URL
ARG NEXT_PUBLIC_DOCS_URL
ARG NEXT_PUBLIC_API_DOMAIN
ARG NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING=true
ARG NEXT_PUBLIC_GITHUB_AUTH_ENABLED=false
ARG NEXT_PUBLIC_GOOGLE_AUTH_ENABLED=false
ARG NEXT_PUBLIC_AUTH_RECOVERY_CODES_ENABLED=true
ARG NEXT_PUBLIC_AUTH_ACCOUNT_PASSWORD_ENABLED=true
ARG NEXT_PUBLIC_SENTRY_DISABLED=true
ARG NEXT_PUBLIC_TELEMETRY_DISABLED=true
ARG NEXT_PUBLIC_STORAGE_KEY=openstead-auth
ARG NEXT_PUBLIC_STRIPE_PUBLIC_KEY
ARG NEXT_PUBLIC_HCAPTCHA_SITE_KEY
ARG NEXT_PUBLIC_CONFIGCAT_SDK_KEY
ARG NEXT_PUBLIC_USERCENTRICS_RULESET_ID
ARG NEXT_PUBLIC_USERCENTRICS_SETTINGS_ID
RUN node -e "for (const key of ['NEXT_PUBLIC_SITE_URL','NEXT_PUBLIC_API_URL','NEXT_PUBLIC_GOTRUE_URL']) { if (new URL(process.env[key]).protocol !== 'https:') throw new Error(key+' must use HTTPS') }"
RUN --mount=type=secret,id=instatus_api_key \
    if [ -s /run/secrets/instatus_api_key ]; then \
      export INSTATUS_API_KEY="$(cat /run/secrets/instatus_api_key)" INSTATUS_SOURCEMAPS=1; \
    fi && \
    env -u INSTATUS_API_KEY NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter studio run build && \
    bash scripts/instatus.sh sourcemaps '=apps/studio/.output/public'

# Assemble the runtime tree at /srv. Nitro's node-server output is
# self-contained (`.output/server` bundles the app with its traced
# dependencies, `.output/public` holds the client assets), so no node_modules
# install is needed. Runtime credentials are injected by the deployment environment.
RUN mkdir -p /srv/apps/studio && \
  cp -a apps/studio/.output /srv/apps/studio/.output

# Copy only compiled code and dependencies
FROM node:26-bookworm-slim AS production
COPY --from=base /etc/ssl/certs /etc/ssl/certs
WORKDIR /app
COPY --from=build /srv ./
# The server reads PORT (the `start` script defaults it to 8082); pin it to
# the port the healthcheck and compose files expect.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
ENTRYPOINT ["docker-entrypoint.sh"]
HEALTHCHECK --interval=5s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT || 3000)+'/sign-in').then((r) => {if (!r.ok) process.exit(1)}).catch(() => process.exit(1))"
CMD ["node", "apps/studio/.output/server/index.mjs"]
