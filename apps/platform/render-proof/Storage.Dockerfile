FROM node:26-alpine3.25
RUN apk add --no-cache g++ make python3 curl
WORKDIR /app
RUN curl -fsSL https://api.github.com/repos/opensteadhq/storage/tarball/f09795e620cb22234df7755a10add44d73b9494e -o /tmp/source.tar.gz && tar -xzf /tmp/source.tar.gz --strip-components=1 && rm /tmp/source.tar.gz
RUN node scripts/ensure-npm-version.cjs && npm ci --ignore-scripts && npm_package_config_node_gyp_nodedir=/usr/local npm rebuild && npm run build && npm prune --omit=dev --ignore-scripts
COPY storage-start.cjs /app/storage-start.cjs
RUN mkdir -p /var/lib/storage && chown node:node /var/lib/storage
USER node
CMD ["node", "storage-start.cjs"]
