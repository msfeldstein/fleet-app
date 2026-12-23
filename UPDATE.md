# Updating Fleet (Agentic Merge Playbook)

Fleet is meant to be customized. This guide is written so an AI coding agent (Claude Code, Cursor, Codex, etc.) can pull upstream updates from GitHub while preserving the user's local changes and resolving merge conflicts intelligently.

## Golden rules

- **Never touch user data:** Do not delete, reset, or overwrite `./data/` or the `claude-auth` and `vault` Docker volumes. All agents, chat threads, workspaces, routines, and saved logins live there.
- **Never discard local work:** Do not run `git reset --hard`, `git checkout -- .`, or `git clean -fd`.

## Step 1: Inspect and snapshot local state

Check the working tree and recent commits:

```bash
git status
git log --oneline -5
```

If there are uncommitted local changes (and they are intentional user customizations, not temporary junk), commit them on the current branch first so nothing can be lost and merge diffs stay clean:

```bash
git add -A
git commit -m "Local customizations before upstream update"
```

Make sure `.env` and `compose.override.yaml` remain untracked (both are gitignored).

## Step 2: Fetch and inspect upstream changes

```bash
git fetch origin main
git log --oneline HEAD..origin/main
git diff --stat HEAD..origin/main
```

If `git log --oneline HEAD..origin/main` prints nothing, tell the user Fleet is already up to date and stop here.

## Step 3: Merge and resolve conflicts intelligently

Run:

```bash
git merge origin/main --no-edit
```

If the merge completes cleanly, continue to Step 4.

If there are merge conflicts:
1. Inspect conflicted files (`git status`) and read both sides of every conflict marker carefully.
2. Check recent history on each conflicted file to understand local intent vs. upstream intent:
   ```bash
   git log -p -n 3 <file>
   ```
3. **Preserve local customizations** (custom prompts, UI tweaks, extra scripts, extra services) while integrating upstream bug fixes and new features.
4. **Never drop upstream security fixes or data-format migrations** (for example, vault isolation, sandbox CSP, auth checks, or store migrations).
5. **Keep future merges conflict-free:** If a conflict came from host-specific settings in `compose.yaml` (ports, extra bind mounts, environment variables), move those local overrides into `.env` and a gitignored `compose.override.yaml` so `compose.yaml` stays aligned with upstream.
6. Verify no conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) remain, stage the resolved files, and finish the merge commit:
   ```bash
   git add <resolved-files>
   git commit --no-edit
   ```

## Step 4: Verify before rebuilding

Syntax-check all JavaScript files and validate the Docker Compose configuration:

```bash
for f in server.js lib/*.js public/*.js browser/*.js; do
  node --check "$f"
done
docker compose config -q
```

Fix any syntax or compose validation error before restarting containers.

## Step 5: Rebuild and verify health

Rebuild and restart Fleet (note: this briefly interrupts any agent mid-turn, which Fleet notes in its thread):

```bash
docker compose up -d --build
docker compose ps
curl -sf "http://127.0.0.1:${PORT:-3000}/" >/dev/null && echo "Fleet is healthy!"
```

If the new build fails to start or misbehaves, inspect `docker compose logs --tail 100 web`. You can revert the merge cleanly without touching `./data/`:

```bash
# If still mid-merge:
git merge --abort

# If the merge was already committed:
git revert -m 1 HEAD --no-edit
docker compose up -d --build
```

## Step 6: Summarize for the user

Report back briefly with:
- What came in from upstream (features/fixes).
- Which local customizations were preserved.
- Any merge conflicts that were resolved (and whether anything was moved into `.env` or `compose.override.yaml`).
