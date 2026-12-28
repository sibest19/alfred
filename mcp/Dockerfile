FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
RUN npm install --global pnpm@12.16.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY db/package.json db/
COPY ingest/package.json ingest/
COPY api/package.json api/
COPY mcp/package.json mcp/
RUN pnpm install --frozen-lockfile
COPY mcp mcp
RUN pnpm --filter @alfred/mcp run build
RUN pnpm --filter @alfred/mcp deploy --prod /prod/mcp

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ENV NODE_ENV=production HTTP_PORT=8080
WORKDIR /app
COPY --from=build /prod/mcp ./
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
