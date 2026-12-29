# vmaker Relay 独立部署镜像。构建上下文为 apps/relay：docker build -t vmaker-relay apps/relay
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    VMAKER_RELAY_HOST=0.0.0.0 \
    VMAKER_RELAY_PORT=5291 \
    VMAKER_RELAY_HOME=/var/lib/vmaker-relay

WORKDIR /app

# 仅复制无依赖运行所需源码，不包含测试与本地配置。
COPY package.json ./
COPY src/index.mjs src/files.mjs src/db.mjs src/mail.mjs src/security.mjs src/catalog.mjs ./src/

RUN mkdir -p "$VMAKER_RELAY_HOME" \
    && chown -R node:node "$VMAKER_RELAY_HOME"

USER node

VOLUME ["/var/lib/vmaker-relay"]
EXPOSE 5291

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.VMAKER_RELAY_PORT || 5291) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.mjs"]
