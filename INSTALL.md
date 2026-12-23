# Installing Fleet

This guide is written so an AI coding agent (Claude Code, Cursor, Codex, etc.) or a human can install and run Fleet on macOS, Linux, Windows/WSL2, or a Raspberry Pi using the user's own Claude subscription or Anthropic API key.

## Prerequisites

Verify Docker and Docker Compose v2 are installed and the Docker daemon is running:

```bash
docker --version
docker compose version
docker info >/dev/null && echo "Docker OK"
```

If Docker is not running, ask the user to start Docker Desktop (macOS/Windows) or the `docker` service (Linux) before continuing.

## Step 1: Configure `.env` (optional)

Copy `.env.example` to `.env` and fill in the user's preferred settings:

```bash
cp .env.example .env
```

Variables:
- `PORT` — Localhost port on `127.0.0.1` (default `3000`).
- `TZ` — IANA timezone used by routines and timestamps (e.g. `America/Los_Angeles`, `America/New_York`, `Europe/London`; default `UTC`).
- `OWNER_NAME` — Optional first name used in agent prompts (leave blank to use generic "the user").
- `FLEET_MODEL` — Default Claude Code model ID (default `claude-opus-5-5`).
- `ANTHROPIC_API_KEY` — Leave unset if using a Claude Pro/Max subscription (Step 3). Only set this if the user wants API-key billing instead.

Never commit `.env` (it is gitignored).

## Step 2: Build and start Fleet

```bash
docker compose up -d --build
```

This builds two containers:
- `web` — Node 22 server + Claude Code CLI. Binds `127.0.0.1:${PORT:-3000}:3000`, mounts `./data` for agent workspaces, and uses a named Docker volume `claude-auth` at `/home/node/.claude`.
- `browser` — Isolated Playwright Chromium + login vault (named volume `vault`), reachable only from `web` on the internal Docker network.

First build takes a couple of minutes (it installs Claude Code and Chromium).

## Step 3: Connect the user's Claude subscription

### Option A: Claude Pro / Max subscription (recommended)

Run interactive OAuth login inside the running `web` container:

```bash
docker compose exec -it web claude login
```

This prints a browser OAuth URL. Have the user open that URL in their browser, sign in with their own Claude Pro/Max account, and complete the prompt in the terminal.

Why this uses a named Docker volume (`claude-auth`):
- Auth tokens persist across `docker compose down` and container rebuilds.
- It works identically on macOS, Linux, Windows/WSL2, and Raspberry Pi (mounting host `~/.claude` fails on macOS because macOS stores Claude credentials in Keychain).

### Option B: Anthropic API key

If the user prefers pay-as-you-go API billing instead of OAuth login, set `ANTHROPIC_API_KEY=sk-ant-...` in `.env` and restart:

```bash
docker compose up -d
```

## Step 4: Verify

Check that both services are up and the web UI responds:

```bash
docker compose ps
curl -sf "http://127.0.0.1:${PORT:-3000}/" >/dev/null && echo "Fleet is up!"
```

Tell the user to open `http://127.0.0.1:${PORT:-3000}` (using their configured `PORT`) and send a test message to a new agent.

## Step 5 (optional): Phone & remote HTTPS access with Tailscale

Fleet binds to `127.0.0.1` by default and should **not** be exposed directly to the public internet. For private HTTPS access from a phone or laptop on the user's tailnet (which also enables iOS Home Screen installation and Web Push notifications):

```bash
tailscale serve --bg ${PORT:-3000}
```

Keep it tailnet-only (`tailscale serve`, **not** `tailscale funnel`).

On iOS Safari, open the Tailscale `https://<machine>.<tailnet>.ts.net` URL, tap **Share → Add to Home Screen**, and enable notifications in Fleet's **Settings (gear icon) → Notifications**.

## Step 6 (optional): MCP servers, Email, and Backups

- **MCP servers:** Ask any agent in chat to connect a service — Fleet agents configure per-agent MCP servers in their own `./.mcp.json` and support OAuth via `/app/bin/mcp-login`.
- **Forwarded email:** Optional. In Fleet **Settings → Email**, you can connect a dedicated Gmail account (with an app password) so forwarded emails are triaged and routed to relevant agents. Never use a primary personal email account.
- **Backups:** All agent threads, workspaces, and settings live in `./data/`. Saved browser logins and browser profiles live in the `vault` Docker volume. Claude auth lives in the `claude-auth` Docker volume.
- **Customizing & updating:** Put host-specific tweaks (ports, extra bind mounts, env vars) in `.env` and a gitignored `compose.override.yaml` so `compose.yaml` stays clean. Commit any code customizations you make — when you want upstream updates later, tell your agent to follow [`UPDATE.md`](./UPDATE.md) for safe agentic pulling and merge conflict resolution.
- **Updating / logs:**
  ```bash
  docker compose logs -f web
  docker compose up -d --build
  ```
