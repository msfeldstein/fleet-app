FROM node:22-slim
# Claude Code (auth persists in the claude-auth volume in compose.yaml), plus the usual tools
# agents need to run MCP servers (npx, uvx) and small scripts. ffmpeg is for camera streams and snapshots.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git curl jq python3 python3-venv python3-pip \
      ffmpeg procps iputils-ping openssh-client && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code --no-audit --no-fund && claude --version
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/
WORKDIR /app
RUN mkdir -p /app/node_modules /home/node/.claude && chown -R node:node /app /home/node
USER node
COPY --chown=node:node . .
ENV PORT=3000 NODE_ENV=production HOME=/home/node
EXPOSE 3000
CMD ["node", "server.js"]
