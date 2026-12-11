# The selfpush relay without Cloudflare: Node, SQLite and files on disk. See docs/docker-setup.md.

# Builds the web client (web/dist). It needs only esbuild, at the version the Cloudflare relay pins.
FROM node:24-slim AS web
WORKDIR /src
COPY server/package.json /tmp/relay-package.json
RUN mkdir server && cd server && npm init -y > /dev/null \
 && npm install --ignore-scripts --no-audit --no-fund "esbuild@$(node -p "require('/tmp/relay-package.json').devDependencies.esbuild")"
COPY spec spec
COPY extension/src extension/src
COPY web web
RUN node web/build.mjs

FROM node:24-slim
WORKDIR /app
# Node runs the TypeScript sources as they are (type stripping); the relay has no runtime dependencies.
COPY server/package.json server/package.json
COPY server/src server/src
COPY --from=web /src/web/dist web/dist
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data PORT=8787 WEB_DIR=/app/web/dist
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/node/main.ts"]
