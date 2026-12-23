# Fleet

A self-hosted multi-agent chat workspace. Each thread is an independent, long-lived Claude Code agent with its own persistent workspace, optional MCP servers, scheduled routines, shared headless browser + credential vault, and optional custom web page.

## Layout
- `server.js`: zero-dependency Node 22 server: `public/`, JSON API + SSE (`/api/events`), agent pages (`/site/<id>/`).
- `lib/runner.js`: one `claude -p` stream-json process per turn (`--resume` per agent, max 3 at once, rest wait),
  Stop, follow-up turn when `.mcp.json` changed, steering (Claude only: messages sent mid-turn are written to the running
  `--input-format stream-json` stdin; the reply continues in a new bubble under them; stdin closes on `result`), `refresh.json` periodic commands. Model: `FLEET_MODEL` in `compose.yaml`.
  Fast mode (`fastMode` in `--settings`) is on for turns the user started, off for routine/email-only turns (`byRoutine`/`byEmail`).
- `lib/models.js`: available models (`meta.model`, picked in an agent's details sheet; defaults to `FLEET_MODEL`). `lib/agy.js`: optional Google models via Antigravity CLI when `/usr/local/bin/agy` is mounted into the container. Changing provider starts a new session with a recap of the last 30 messages. Email triage (`consider`) always runs on Claude.
- `data/agents/<id>/rewind.json` `{ids, model}`: one-off, applied at startup: removes those messages (copy kept) and forgets the session.
- `lib/prompt.js`: system prompt given to every agent (page, refresh, routines, MCP, name). Parameterized by `OWNER_NAME`.
- `lib/routines.js`: timers agents set in `routines.json`; a due one is posted as a pending message (`routine` field) that wakes the agent. Due times: `meta.routines`.
  An answer of exactly `[quiet]` = nothing to report: not unread, and consecutive quiet runs collapse to the latest (`removed` event).
  Emails can be answered `[quiet]` too (`byEmail`): then the email and the reply are both removed from the thread (`dropQuietEmail`; also swept at startup, copy kept as `messages-before-quiet-email-*.json`). Neither a routine nor an email moves the agent up or marks it unread; only the reply does.
- `lib/store.js`: `data/agents/<id>/{meta.json,messages.json,workspace/}`. Deleting moves it to `data/trash/`.
- Agents send files in chat by linking workspace paths in markdown (`md.js`): images show, video/audio play, anything else is a
  download card. `/api/agents/<id>/files/` serves any workspace file except hidden paths (also via symlink) and key-like names
  (`SECRET`); only `INLINE` types show inline, the rest download, all with a sandbox CSP (agent HTML must never run as Fleet).
  `![title](x.html)` embeds a live mini page: `/embed/<id>/<path>` serves workspace files with the same sandbox as `/site/`
  (+ a script inserted after the doctype that posts `{fleetEmbedHeight}` so `app.js` sizes the iframe, and defines
  `fleet.send(text)` -> `{fleetSend}`, which `app.js` posts as the user's message, only from embeds in the open chat, max 1 per 1.5 s per frame). `put()` morphs messages in place
  (`morph()`) instead of resetting `innerHTML`, so embeds don't reload while a reply streams.
- Workspace files the app reads: `name.txt` (consumed), `site/index.html`, `refresh.json`, `routines.json`, `.mcp.json`, `uploads/`.
- `browser/server.js`: separate `browser` container: the vault (saved logins) + a Chromium per agent (Playwright), offered to every
  agent as the built-in MCP server `fleet` (`/mcp/<agent id>`; tools `browser_*`, `list_logins`, `request_login`, `fill_login`).
  After every browser action `humanCheck()` clicks visible reCAPTCHA/hCaptcha/Cloudflare Turnstile "I am human" boxes (once per frame)
  and waits out Cloudflare's "Just a moment" page; it never solves picture puzzles.
  After each browser step it keeps a screenshot (`GET /shot/<agent>`, taken once); `runner.js` fetches it when the step finishes,
  saves it to the workspace's `browser-shots/` (newest 400 kept) and sets `shot` on that step part, shown in the steps list. `request_login` becomes a `{t:'login'}` message part, shown as an "Add login" card. Web proxies `/api/logins` to it.
- `browser/mail.js` (in the `browser` container): polls a dedicated Gmail account made only for the agents (inbox + spam) over IMAP with its app password, queues verified emails. `lib/mail.js` (web)
  collects them, asks every agent via `runner.consider` (forked `claude -p` session, no tools, `--no-session-persistence`, so nothing shows
  in the thread), then posts the email as a normal pending message (`email` field) to those that say yes. Log: `data/mail/index.json`.
- `lib/push.js`: Web Push with no deps (VAPID + aes128gcm by hand; keys and device subscriptions in `data/push.json`). `public/sw.js` shows them.
  Turned on per device in Settings > Notifications (iOS: only from the Home Screen app over HTTPS). `runner.finish` notifies
  for every non-quiet, non-stopped reply unless a Fleet screen posted `/api/push/presence` in the last 45 s (visible, focused, touched within 60 s).
- `bin/mcp-login`: OAuth sign-in for MCP servers split over two chat turns (start -> URL, finish <- pasted redirect URL).
  Needs a pty and a local-scope copy of the server, because `claude mcp login` refuses unapproved `.mcp.json` entries.
- `public/`: vanilla ES modules, no build; live on reload. `flag.js` = blob-with-eyes avatars, `md.js` = markdown.

## Container
- Agents run in the `web` container with `bypassPermissions`. `/app` is mounted read-only so they can't modify Fleet itself; data lives at
  `/data` (outside `/app`, so agents don't inherit this `CLAUDE.md` or git repo). Claude Code auth persists in the `claude-auth` named volume at `/home/node/.claude`.
- Only `.mcp.json` servers load (`--strict-mcp-config`, claude.ai connectors off, host user settings/plugins off).
- No mDNS (`.local`) in the container; use IP addresses for LAN devices.
- `browser` needs `seccomp=unconfined` so Chromium's own sandbox works. Profiles (sign-ins) live in the `vault` volume; idle browsers close after 15 min.
- Restarting interrupts agents that are mid-turn; the thread notes that.

## Security
- Vault: logins are shared by all agents. Passwords must never be reachable by an agent. They live in the named volume `vault`, mounted only in `browser` (agents have a shell in `web`). No API returns passwords; there is no edit, only add/replace and remove.
- `fill_login` fills only `type=password` fields on the saved site (or subdomains; https unless LAN or saved as `http://`). All tool output goes through `scrub()`, screenshots mask fields. Don't add browser tools that run JavaScript, open `file://`, or press Ctrl/Cmd shortcuts.
- Email: use a dedicated mailbox for agents, never your primary email account. Its app password stays in the `vault` volume and no API returns it. Only accept mail from a listed sender with DMARC pass in Google's topmost Authentication-Results, or a Gmail auto-forward (`auto`: SPF pass for envelope sender `<listed>+caf_=<mailbox>`, plus DMARC pass for the original sender); never trust `From` or `X-Forwarded-For` alone.
- Non-GET API calls need the `X-Fleet: 1` header (forces a CORS preflight, so other sites and agent pages can't drive agents).
- Agent pages are sandboxed without same-origin (iframe attribute + CSP). Keep both.

## UI & iOS Home Screen
- Desktop (>=820px): list and page widths are draggable (`.split` handles, `layout()` in `app.js`, saved in localStorage `fleet.listW`/`fleet.siteW`).
- List search: names are filtered in the browser (shown first), message text comes from `GET /api/search?q=` (every word must appear; up to 3 newest hits per agent, quiet replies skipped). Tapping a message hit opens the chat scrolled to it (`jumpTo`). Hidden in slim mode.
- Agent message articles have class `agent`, list rows `entry`; don't reuse those names.
- Settings (gear) is a sheet listing Notifications, Email and Vault; each opens as its own sheet on top.
- Navigation is by hash. Go deeper with `go()`, close/back with `up()` so iOS edge swipe works cleanly.
- Don't add `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">`: on iOS it makes the home-screen app's viewport shorter than the screen by the status-bar height (WebKit bug 313800). Keep `viewport-fit=cover` and pad bars with `env(safe-area-inset-*)`.

## App icon
- `public/icon.svg` + `public/icon-180.png` (Home Screen). ImageMagick renders this SVG wrong; make the PNG with the `browser`
  container's Chromium (playwright-core in `/deps`, `executablePath: /usr/bin/chromium`, screenshot a 180x180 page).
