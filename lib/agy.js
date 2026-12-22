'use strict';
// Google's models, through an optional mounted Antigravity CLI (agy). Same job as claude in runner.js, different dialect:
// it has no system-prompt flag and reads MCP servers only from a file, so both are written to ./.agents in the workspace.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const systemPrompt = require('./prompt');

const CHUNK = 9000; // keeps each rule file under Antigravity's size limit
const OWN = /^fleet-\d+\.md$/;

const NOTES = `Differences on this model
- You run on Google's Antigravity CLI. Where these instructions name mcp__fleet__<tool>, that is <tool> on the MCP server "fleet" (use call_mcp_tool). ToolSearch does not exist here.
- For websites use the fleet browser tools, not your built-in browser tools. For timers use routines.json, not your schedule tool. You cannot ask questions with a tool: ask in your reply.
- ./CLAUDE.md is your notes file. Fleet shows it to you below; keep updating that file, not AGENTS.md or GEMINI.md.
- ./.agents/rules/fleet-*.md and ./.agents/mcp_config.json are written by Fleet on every turn; do not edit them. MCP servers go in ./.mcp.json as described. Servers signed in with /app/bin/mcp-login do not work on this model; if one is needed, say so.
- Do not read or change anything in ~/.gemini, except the tool descriptions in ~/.gemini/antigravity-cli/mcp.
- Do not link to local files in replies (no file:// links).`;

function split(text) {
  const out = [];
  let cur = '';
  for (let line of text.split('\n')) {
    for (; line.length > CHUNK; line = line.slice(CHUNK)) { if (cur) out.push(cur); cur = ''; out.push(line.slice(0, CHUNK)); }
    if (cur.length + line.length > CHUNK) { out.push(cur); cur = ''; }
    cur += line + '\n';
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function prepare(a, browser, mcpFile) {
  const ws = store.workspaceOf(a), rules = path.join(ws, '.agents', 'rules');
  fs.mkdirSync(rules, { recursive: true });
  let notes = ''; try { notes = fs.readFileSync(path.join(ws, 'CLAUDE.md'), 'utf8').trim(); } catch {}
  const text = `${systemPrompt(a)}\n\n${NOTES}${notes ? `\n\nYour notes (./CLAUDE.md)\n${notes}` : ''}`;
  for (const f of fs.readdirSync(rules)) if (OWN.test(f)) fs.unlinkSync(path.join(rules, f));
  split(text).forEach((t, i) => fs.writeFileSync(path.join(rules, `fleet-${i + 1}.md`), `---\ntrigger: always_on\n---\n${t}`));

  const servers = {};
  if (mcpFile) for (const [name, { url, type, ...s }] of Object.entries(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers)) servers[name] = url ? { ...s, serverUrl: url } : s;
  servers.fleet = { serverUrl: `${browser}/mcp/${a.id}`, headers: { 'X-Fleet': '1' } };
  const file = path.join(ws, '.agents', 'mcp_config.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
  return Object.keys(servers);
}

// The value has to be attached to -p, or agy takes the next flag as the prompt.
const args = (model, session, prompt) => ['--model', model, '--output-format', 'stream-json', '--dangerously-skip-permissions',
  ...(session ? [`--conversation=${session}`] : []), `-p=${prompt}`];

// Antigravity's tool names, translated to the Claude Code ones that runner.js describes.
function tool(info) {
  const p = info.parameters || {}, file = p.Path || p.AbsolutePath || p.TargetFile || '';
  switch (info.name) {
    case 'run_command': return ['Bash', { command: p.CommandLine }];
    case 'read_file': case 'view_file': return ['Read', { file_path: file }];
    case 'write_file': case 'write_to_file': return ['Write', { file_path: file }];
    case 'edit_file': case 'replace_file_content': case 'multi_replace_file_content': case 'sed_file': return ['Edit', { file_path: file }];
    case 'search_web': return ['WebSearch', { query: p.query }];
    case 'read_url_content': return ['WebFetch', { url: p.Url || p.url }];
    case 'call_mcp_tool': return [`mcp__${p.ServerName}__${p.ToolName}`, p.Arguments || {}];
    default: { const n = String(info.name || 'tool').replace(/_/g, ' '); return [n[0].toUpperCase() + n.slice(1), {}]; }
  }
}

module.exports = { prepare, args, tool };
