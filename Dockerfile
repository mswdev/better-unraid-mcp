# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
COPY schema ./schema
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
RUN apk add --no-cache su-exec
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    MCP_DATA_DIR=/data/server
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/schema ./schema
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/better-unraid-mcp-entrypoint
RUN mkdir -m 0755 /data && mkdir /data/server && chown node:node /data/server
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=5s --retries=3 \
  CMD [ "${MCP_TRANSPORT:-stdio}" = "stdio" ] || wget -q -O /dev/null "http://127.0.0.1:${MCP_HTTP_PORT:-3000}/healthz" || exit 1
ENTRYPOINT ["/usr/local/bin/better-unraid-mcp-entrypoint"]
CMD ["node", "/app/dist/index.js"]
