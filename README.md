# Fleet

Self-hosted multi-agent workspace powered by Claude Code. Each chat thread is its own long-lived agent with an isolated persistent workspace, full shell inside Docker, MCP server support, scheduled routines, a shared headless browser with a password-isolated login vault, and a mobile-friendly web UI.

## What you get
- **Isolated per-agent workspaces:** Each agent lives in `./data/agents/<id>/workspace/` with its own `CLAUDE.md` memory, files, and conversation history.
- **Built-in browser & login vault:** A separate `browser` container runs Playwright Chromium and stores saved credentials in an isolated Docker volume — agents can use `fill_login` on matching sites without ever seeing your passwords.
- **Routines & background refresh:** Agents can schedule their own wake-ups (`routines.json`) and lightweight polling scripts (`refresh.json`).
- **MCP connections:** Agents can install and configure MCP servers per workspace via `.mcp.json` (including OAuth via `/app/bin/mcp-login`).
- **Optional agent mini-sites:** Any agent can publish a sandboxed status page by writing `./site/index.html`.
- **Phone-friendly PWA & Web Push:** Works great on desktop and mobile, with optional Tailscale HTTPS and iOS Home Screen notifications.

## Install with an AI agent (recommended)

Hand this repo to Claude Code, Cursor, Codex, or any coding agent:

> Clone this repo and follow `INSTALL.md`.

## Quick start (manual)

```bash
cp .env.example .env          # optional: set PORT, TZ, OWNER_NAME
docker compose up -d --build
docker compose exec -it web claude login
```

Open `http://127.0.0.1:3000` (or your configured `PORT`).

For full setup details — including using your own Claude Pro/Max subscription vs. an API key, Tailscale HTTPS access from your phone, MCP servers, and backups — see [`INSTALL.md`](./INSTALL.md).

## Updating

You're encouraged to customize your own copy of Fleet. When you want to pull the latest upstream improvements without losing your local changes, just tell your coding agent:

> Follow `UPDATE.md` to pull the latest updates from GitHub while keeping my local changes.

If you haven't modified any tracked files, a plain `git pull && docker compose up -d --build` works too.
