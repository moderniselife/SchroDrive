# syntax=docker/dockerfile:1

# ==================== Backend Build ====================
FROM oven/bun:latest AS deps
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile 2>/dev/null || bun install

FROM oven/bun:latest AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY src ./src
RUN bun run build

# ==================== Web GUI Build ====================
FROM oven/bun:latest AS web-deps
WORKDIR /app/web
COPY web/package.json web/bun.lock* ./
RUN bun install --frozen-lockfile 2>/dev/null || bun install

FROM oven/bun:latest AS web-build
WORKDIR /app/web
COPY --from=web-deps /app/web/node_modules ./node_modules
COPY web/ ./
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
RUN bun run build

# ==================== Torrent Engine Build ====================
# Compiled on the build machine for each target: under emulation it would take an hour.
FROM --platform=$BUILDPLATFORM rust:1-bookworm AS engine
ARG TARGETARCH
ARG BUILDARCH
WORKDIR /engine
COPY engine/ ./
RUN sh ./build-for.sh "${TARGETARCH:-$(dpkg --print-architecture)}" "${BUILDARCH:-$(dpkg --print-architecture)}" /schrodrive-torrents

# ==================== Final Runner ====================
FROM oven/bun:latest AS runner
WORKDIR /app
ENV NODE_ENV=production

# Install system dependencies
# Note: oven/bun is Debian-based, not Alpine — use apt instead of apk
RUN apt-get update && apt-get install -y --no-install-recommends \
    fuse3 curl ca-certificates supervisor unzip iproute2 openvpn \
    && rm -rf /var/lib/apt/lists/* \
    && printf 'user_allow_other\n' >> /etc/fuse.conf || true

# rclone from its official release, not Debian's package (v1.60, from 2022):
# newer releases fix WebDAV and VFS cache bugs that hit mounts like ours.
ARG RCLONE_VERSION=v1.76.0
ARG TARGETARCH
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$arch" in amd64|arm64|arm) ;; *) echo "unsupported arch $arch" && exit 1 ;; esac \
    && curl -fsSL -o /tmp/rclone.zip "https://downloads.rclone.org/${RCLONE_VERSION}/rclone-${RCLONE_VERSION}-linux-${arch}.zip" \
    && unzip -q /tmp/rclone.zip -d /tmp \
    && install -m 0755 "/tmp/rclone-${RCLONE_VERSION}-linux-${arch}/rclone" /usr/bin/rclone \
    && rm -rf /tmp/rclone.zip "/tmp/rclone-${RCLONE_VERSION}-linux-${arch}" \
    && rclone version | head -n 1

# Copy web GUI before the backend artifact so backend-only changes do not
# invalidate the large web dependency/artifact layers below.
COPY package.json ./
RUN bun install --production
COPY --from=web-build /app/web/.next ./web/.next
COPY --from=web-build /app/web/public ./web/public
COPY --from=web-build /app/web/package.json ./web/
COPY --from=web-build /app/web/node_modules ./web/node_modules

# SchroDrive's own torrent client (off unless LOCAL_TORRENTS_ENABLED=true)
COPY --from=engine /schrodrive-torrents /usr/local/bin/schrodrive-torrents

# Keep the small, frequently changing backend artifact last.
COPY --from=build /app/dist ./dist

# Fallback video served when a file cannot be fetched
COPY assets ./assets

# Watchtower pre-update hook: postpones updates while someone is watching
COPY scripts/watchtower-pre-update.sh /app/scripts/watchtower-pre-update.sh
RUN chmod +x /app/scripts/watchtower-pre-update.sh

# Copy entrypoint script
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Expose ports: 8978 for backend API, 3000 for web GUI
EXPOSE 8978 3000 7000

# Environment variable to control web GUI
ENV RUN_WEB_GUI=false
ENV WEB_PORT=3000
ENV BACKEND_URL=http://localhost:8978

# Allow Bun (JSC) to use up to 16 GB heap for large in-memory caches
# (e.g. 31k+ directory listings from HTTP adapters)
ENV BUN_JSC_forceRAMSize=17179869184

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["serve"]
