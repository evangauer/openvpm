FROM node:24.22.1-alpine AS build
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/config ./packages/config
COPY packages/receptionist ./packages/receptionist
COPY apps/receptionist ./apps/receptionist
RUN pnpm install --filter @openpims/receptionist-runtime... --frozen-lockfile
RUN pnpm --filter @openpims/receptionist-runtime build

FROM node:24.22.1-alpine AS runner
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app
COPY --from=build /app /app
RUN mkdir -p /var/lib/openvpm-receptionist && chown node:node /var/lib/openvpm-receptionist
ENV NODE_ENV=production PORT=3011 RECEPTIONIST_STATE_DIR=/var/lib/openvpm-receptionist
USER node
EXPOSE 3011
CMD ["node", "apps/receptionist/dist/main.js"]
