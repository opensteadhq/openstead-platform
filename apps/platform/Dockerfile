FROM node:26-bookworm AS build
RUN npm install -g pnpm@12.21.0
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter @openstead/platform... --config.allowUnusedPatches=true
RUN pnpm --filter @openstead/platform --config.allowUnusedPatches=true deploy --legacy --prod /srv/apps/platform
RUN test ! -e /srv/apps/platform/.env

FROM node:26-bookworm-slim AS production
COPY --from=build /etc/ssl/certs /etc/ssl/certs
WORKDIR /srv
COPY --from=build --chown=node:node /srv ./
COPY --from=build --chown=node:node /app/apps/studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/*.constants.ts ./apps/studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=10000
USER node
EXPOSE 10000
HEALTHCHECK --interval=10s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "apps/platform/src/server.ts"]
