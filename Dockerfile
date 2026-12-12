FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/web-contracts/package.json packages/web-contracts/
COPY packages/web-client/package.json packages/web-client/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN pnpm build:contracts \
    && pnpm exec tsc \
    && pnpm --filter consensus-agent deploy --prod /runtime

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=10000
WORKDIR /app
COPY --from=build --chown=node:node /runtime/ ./
USER node
EXPOSE 10000
STOPSIGNAL SIGTERM
CMD ["node", "dist/web/main.js"]
