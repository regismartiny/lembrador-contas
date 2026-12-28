FROM oven/bun:1.3.5 AS client-builder

WORKDIR /home/bun/lembrador-contas

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY vite.config.js tsconfig.json ./
COPY client ./client
RUN bun run build:client \
    && find client vite.config.js package.json -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | awk '{print $1}' > dist/client/.build-hash

FROM oven/bun:1.3.5

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /home/bun/lembrador-contas

# Install the locked production dependencies at build time
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile --production \
    && sha256sum package.json bun.lock > node_modules/.lock-hash

# Copy source (overridden by volume mount in development, baked-in for production)
COPY --chown=bun:bun . .
COPY --from=client-builder --chown=bun:bun /home/bun/lembrador-contas/dist/client ./dist/client
COPY --from=client-builder --chown=bun:bun /home/bun/lembrador-contas/dist/client /home/bun/.prebuilt-client
RUN chown -R bun:bun /home/bun

USER bun

CMD ["sh", "./scripts/start-container.sh", "bun", "run", "start"]
