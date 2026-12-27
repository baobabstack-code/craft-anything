FROM node:22-slim

ARG CRAFT_VERSION=0.7.0
ARG TARGETARCH

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl chromium && \
    rm -rf /var/lib/apt/lists/*

RUN ARCH=$([ "$TARGETARCH" = "arm64" ] && echo "aarch64" || echo "x86_64") && \
    URL="https://github.com/storytold/craft-anything/releases/download/v${CRAFT_VERSION}/craft-anything-${CRAFT_VERSION}-linux-${ARCH}.tar.gz" && \
    curl -fsSL "$URL" -o /tmp/craft.tar.gz && \
    mkdir -p /tmp/craft && \
    tar -xzf /tmp/craft.tar.gz -C /tmp/craft && \
    BIN=$(find /tmp/craft -type f -name "craft-anything-cli" | head -n 1) && \
    test -n "$BIN" && \
    install -m 0755 "$BIN" /usr/local/bin/craft-anything-cli && \
    rm -rf /tmp/craft /tmp/craft.tar.gz && \
    craft-anything-cli --version

WORKDIR /app
COPY mcp-http-bridge.mjs /app/mcp-http-bridge.mjs

RUN mkdir -p /data/craft && chmod 777 /data/craft
ENV HOME=/data/craft
ENV PORT=8080
ENV HOST=0.0.0.0
ENV CHROME_PATH=/usr/bin/chromium

VOLUME ["/data/craft"]
EXPOSE 8080

CMD ["node", "/app/mcp-http-bridge.mjs"]
