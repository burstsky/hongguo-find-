FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Shanghai

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.js ./
COPY scripts ./scripts
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data \
  && chown -R node:node /app

USER node
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--no-warnings", "server.js"]
