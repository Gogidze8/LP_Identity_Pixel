FROM node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384

ARG APP_VERSION=dev
ARG SOURCE_REVISION=unknown

LABEL org.opencontainers.image.title="identity-pixel" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${SOURCE_REVISION}"

WORKDIR /app

COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts

ENV NODE_ENV=production \
    LISTENER_HOST=0.0.0.0 \
    LISTENER_PORT=8876 \
    LISTENER_LOG_DIR=/app/logs

USER node

EXPOSE 8876

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const s=require('node:net').connect(8876,'127.0.0.1',()=>{s.end();process.exit(0)});s.setTimeout(2000,()=>{s.destroy();process.exit(1)});s.on('error',()=>process.exit(1))"

CMD ["node", "src/server.mjs"]
