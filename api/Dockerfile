# HTTP API. Build from the repository root: docker build -f api/Dockerfile .
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS build
WORKDIR /app
RUN npm install --global pnpm@12.16.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY db/package.json db/
COPY ingest/package.json ingest/
COPY api/package.json api/
RUN pnpm install --frozen-lockfile
COPY db db
COPY api api
RUN pnpm --filter @alfred/api... run build
RUN pnpm --filter @alfred/api deploy --prod /prod/api

FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
RUN apt-get update \
  && apt-get install -y --no-install-recommends poppler-utils python3-pil tesseract-ocr tesseract-ocr-eng tesseract-ocr-ita util-linux \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HTTP_PORT=8080
WORKDIR /app
COPY --from=build /prod/api ./
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
