# The vault and the agents' web browser. Separate from "web" on purpose: agents have a shell there, not here.
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium chromium-sandbox fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /deps /vault && npm install --prefix /deps --no-audit --no-fund playwright-core@1.66.1 imapflow@2.15.1 mailparser@3.15.6 html-to-text@10.0.1 && chown node:node /vault && chmod 700 /vault
ENV NODE_PATH=/deps/node_modules NODE_ENV=production
WORKDIR /app
COPY server.js mail.js ./
USER node
EXPOSE 3100
CMD ["node", "server.js"]
