FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate && pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN node scripts/check-build-entrypoints.cjs && npm test && npm run build:all

FROM node:22-alpine
COPY --from=build /app/dist/submission-checker-extension.zip /artifacts/
COPY --from=build /app/dist/qa/applyflow-qa-extension.zip /artifacts/
USER node
HEALTHCHECK CMD test -s /artifacts/submission-checker-extension.zip && test -s /artifacts/applyflow-qa-extension.zip
CMD ["sleep", "infinity"]
