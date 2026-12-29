FROM node:24-bookworm-slim AS application
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY server.mjs ./
FROM postgres:17-bookworm
RUN useradd --create-home --uid 1000 proof
COPY --from=application /usr/local/bin/node /usr/local/bin/node
COPY --from=application /app /app
WORKDIR /app
USER proof
CMD ["node", "server.mjs"]
