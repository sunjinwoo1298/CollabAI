# -----------------------------------------------------------------------------
# Stage 1: Base image
# -----------------------------------------------------------------------------
FROM node:20-alpine AS base
RUN apk add --no-cache libc6-compat
WORKDIR /app

# -----------------------------------------------------------------------------
# Stage 2: Dependencies
# -----------------------------------------------------------------------------
FROM base AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY prisma ./prisma/
COPY prisma7.config.ts ./

RUN npm ci

# -----------------------------------------------------------------------------
# Stage 3: Builder (Generate Prisma & prune devDependencies)
# -----------------------------------------------------------------------------
FROM base AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY prisma ./prisma/
COPY prisma7.config.ts ./
COPY types ./types/
COPY lib ./lib/
COPY ws-server ./ws-server/
COPY tsconfig.json ./

# Generate Prisma Client to app/generated/prisma
RUN npx prisma generate

# Prune devDependencies to keep the image minimal
RUN npm prune --omit=dev && npm cache clean --force

# -----------------------------------------------------------------------------
# Stage 4: Production runner
# -----------------------------------------------------------------------------
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=1234
ENV HOST=0.0.0.0

# Security: Run as non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 wsuser

# Copy only runtime dependencies and source files
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/app/generated ./app/generated
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/types ./types
COPY --from=builder /app/ws-server ./ws-server
COPY --from=builder /app/tsconfig.json ./tsconfig.json

USER wsuser

EXPOSE 1234

CMD ["npx", "tsx", "ws-server/src/server.ts"]
