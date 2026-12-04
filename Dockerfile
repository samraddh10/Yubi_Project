# Base image pinned by digest (node 22.23.5, npm 10.9.9) so every build starts from the same bytes.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# ---- build: install exact dependencies from the lockfile, compile TypeScript, bundle the dashboard UI (Vite), keep tests for `make test`
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY tests ./tests
RUN npm run build

# ---- runtime: production dependencies + compiled output only, running as a non-root user
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# dist/ holds the compiled CLI and server, and dist/web the bundled dashboard UI (React is bundled, so it is not a runtime dependency).
COPY --from=build /app/dist ./dist
# The hand-written fixtures are part of the default sample run (adversarial calls, malformed and redelivered records).
COPY --from=build /app/tests/fixtures ./tests/fixtures
RUN mkdir -p /app/out && chown node:node /app/out
USER node
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["run"]
