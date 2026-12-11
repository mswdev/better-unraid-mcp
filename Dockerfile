# syntax=docker/dockerfile:1
# Better Unraid MCP image. Serves the HTTP transport on port 3000 for remote/hosted MCP clients,
# or stdio with MCP_TRANSPORT=stdio and docker run -i.
# In HTTP mode the server refuses to start without MCP_HTTP_BEARER_TOKEN unless
# MCP_HTTP_ALLOW_UNAUTHENTICATED=true (see README → Docker).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
COPY schema ./schema
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
# su-exec switches to the node user and replaces itself with the server.
# Never add tailscale here: Unraid's Tailscale hook would then skip installing jq, which it needs, and never finish.
RUN apk add --no-cache su-exec
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    MCP_DATA_DIR=/data/server
WORKDIR /app
# Owned by root and readable by every user: the server can run this code but not change it.
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/schema ./schema
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/better-unraid-mcp-entrypoint
# Map /data to a host folder (on Unraid, under appdata) so its contents survive updates.
# /data stays root-owned so the server cannot move or replace what root keeps there, such as
# Tailscale state; the server writes only to MCP_DATA_DIR (/data/server) inside it.
RUN mkdir -m 0755 /data && mkdir /data/server && chown node:node /data/server
VOLUME /data
EXPOSE 3000
# Passes in stdio mode, which has no listener; otherwise GET /healthz must succeed.
# Blank variables count as unset, as they do for the server.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=5s --retries=3 \
  CMD [ "${MCP_TRANSPORT:-stdio}" = "stdio" ] || wget -q -O /dev/null "http://127.0.0.1:${MCP_HTTP_PORT:-3000}/healthz" || exit 1
# Starts as root so Unraid's Tailscale hook can run and the entrypoint can keep /data root-owned
# and hand MCP_DATA_DIR to node; the entrypoint then runs the server as node.
# Unraid joins these lists with spaces and splits them again, so no item may contain a space.
ENTRYPOINT ["/usr/local/bin/better-unraid-mcp-entrypoint"]
CMD ["node", "/app/dist/index.js"]
