# claude-launcher

**Start Claude Code on your computer from the Claude app on your phone.**

Ask Claude: *"start a Claude Code session in my-app"*. A few seconds later a fresh session is running on your computer and waiting for you under **Code** in the Claude app. Pick up yesterday's conversation the same way: *"what was I doing in my-app? resume the login fix one."*

No tunnel, no domain, no open ports, no VPN. Your computer makes one outgoing connection to a tiny Cloudflare Worker that runs free on your own account.

> Not affiliated with or endorsed by Anthropic. It drives the official `claude` CLI and its documented Remote Control feature.

## Why

[Remote Control](https://code.claude.com/docs/en/remote-control) lets you use a Claude Code session on your computer from your phone, but only a session that is **already running**. If you're away from your desk with no terminal open, there's nothing to connect to.

claude-launcher fills that gap. It's a custom connector for Claude with seven tools:

| Tool | What it does |
|---|---|
| `status` | Is the computer online? Is Claude Code signed in, and when does that sign-in end? |
| `list_folders` | Your project folders, most recently used first, with git branch and whether Claude Code trusts them |
| `recent_sessions` | Past conversations: title, folder, first message, branch, running now or not |
| `start_session` | Start a new, empty session in a folder |
| `resume_session` | Reopen a past conversation with its history |
| `list_sessions` | Background sessions running now |
| `stop_session` | Stop a session started from the phone (the conversation is kept) |

## Quick start

You need: macOS, Node 22+, Claude Code signed in with a Claude subscription, and a free Cloudflare account.

```sh
git clone https://github.com/theycallmeholla/claude-launcher && cd claude-launcher
cd worker && npm ci && npx wrangler login && cd ..
node scripts/setup.mjs
```

Setup deploys the Worker to your Cloudflare account, makes a sign-in passphrase, installs a background service and waits for it to connect. Then:

1. In Claude Code, run `/config` and turn on **Enable Remote Control for all sessions** (so new sessions appear in the app).
2. In claude.ai, open **Settings → Connectors → Add custom connector** and paste the URL that setup printed (it ends in `/mcp`).
3. Sign in with the passphrase from `~/.config/claude-launcher/passphrase.txt`.
4. On your phone, start a chat, make sure the connector is on, and ask for a session.

Check everything works without the app:

```sh
node scripts/e2e.mjs        # signs in like Claude does, calls every tool, starts and stops one session
```

## How it works

```mermaid
sequenceDiagram
    participant P as Claude app (phone)
    participant W as Worker + Durable Object<br/>(your Cloudflare account)
    participant B as bridge (your computer)
    participant C as claude CLI
    B->>W: outgoing WebSocket, kept open (secret in header)
    P->>W: start_session("my-app")  [OAuth token]
    W->>B: {op: "start", folder: "my-app"}
    B->>C: claude --bg -n phone-my-app  (cwd = ~/code/my-app)
    C-->>P: session appears under Code (Remote Control)
```

- **Worker** (`worker/`): an MCP server behind OAuth 2.1 (`@cloudflare/workers-oauth-provider`). Its sign-in page asks for your passphrase. A Durable Object holds the bridge's WebSocket using the hibernation API (heartbeats are answered without waking the object, so an idle connection doesn't keep it running) and forwards each tool call over that socket. A socket that misses its heartbeat for 60 s counts as offline, so a sleeping computer gets a quick "can't reach" answer instead of a long wait.
- **Bridge** (`bridge/`): a dependency-free Node script. It connects out, sends a heartbeat every 25 s, reconnects with backoff, and runs `claude` with a fixed argument list (never a shell).
- **Service** (`scripts/service.mjs`): a launchd agent that keeps the bridge running and restarts it if it dies.

## Security model

The connector can start processes on your computer, so it's locked down on purpose:

- **Sessions start empty.** There is no way to send a first prompt. If a web page or email tricks Claude into calling `start_session`, the worst it can do is open an idle session. Resumed sessions also wait for your next message.
- **Folders are fenced.** Sessions only start inside the folders you list. Paths are resolved after following symlinks, and `..` and hidden folders are refused.
- **Claude Code's own trust prompt still applies.** A folder Claude Code hasn't trusted is refused, and the connector tells you to trust it from a terminal. It never trusts folders for you.
- **Sign-in:** OAuth with PKCE. The Worker stores only a SHA-256 hash of the passphrase, compares it in constant time, and rate-limits tries per IP (5 per 15 minutes) plus a global limit. The plain passphrase stays on your computer in `passphrase.txt` (mode 0600) so you can read it when adding the connector.
- **Bridge secret:** 256-bit, sent only in the WebSocket header, compared in constant time. It's stripped from the environment `claude` runs with, so sessions can't read it.
- **Limits:** one start every 5 seconds, at most 8 running sessions started from the phone, and `stop_session` only stops those.
- **What leaves your computer:** the computer's name, the full paths of your configured folders (which include your username), folder names, git branches, session titles, and the first 140 characters of each conversation's first message (turn that off with `"showFirstPrompt": false`). Your Claude account email is filtered out of `status`.

## Configuration

`~/.config/claude-launcher/config.json` (mode 0600, written by setup):

```json
{
  "workerUrl": "https://claude-launcher.<you>.workers.dev",
  "bridgeSecret": "…",
  "roots": ["~/code", "~/work"],
  "maxLive": 8,
  "showFirstPrompt": true
}
```

With several `roots`, folder names are prefixed with the root's name (`work/api`).

## Things worth knowing

- **Your computer must be on and awake.** While it sleeps, tools answer "can't reach the computer". After it wakes, the bridge notices the dead connection within about 35 seconds (heartbeat every 25 s, 10 s to answer) and reconnects.
- **Idle background sessions stop after about an hour.** That's a Claude Code rule. Start one when you're ready to use it.
- **Claude Code's sign-in on the computer has a fixed end date.** `status` shows it and warns 3 days ahead. Renew it with `claude auth login`. A `claude setup-token` token can't run Remote Control sessions, so it doesn't help here.
- **Background sessions inherit their environment from Claude's background daemon**, which the first `claude --bg` starts. The bridge gives it the same PATH a terminal gets, so your tools and MCP servers work.
- **macOS privacy settings** can stop a background service from reading `~/Documents`, `~/Desktop` or `~/Downloads`. The service log says `NO FOLDER ACCESS` and names the program to allow under System Settings → Privacy & Security.
- **Started by launchd, `claude --bg` hangs silently unless `USER`, `LOGNAME` and `SHELL` are set.** The service sets them. This one took a while to find.
- `recent_sessions` reads Claude Code's saved conversations under `~/.claude/projects`. That format isn't documented, so the reader treats every field as optional.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Can't reach the computer" | `node scripts/service.mjs status`, then `node scripts/service.mjs logs` |
| "Claude Code doesn't trust …" | Run `claude` once in that folder from a terminal and accept |
| Session doesn't show in the app | Turn on Remote Control for all sessions in `/config` |
| New tools don't show in Claude | Disconnect and reconnect the connector |
| Sign-in says too many tries | Wait 15 minutes |

## Uninstall

```sh
node scripts/service.mjs uninstall
cd worker && npx wrangler delete -c wrangler.local.jsonc
rm -rf ~/.config/claude-launcher
```

Then remove the connector in claude.ai.

## Development

```sh
npm test                      # bridge unit tests (node:test, no dependencies)
cd worker && npm run check    # type-check the Worker
node scripts/e2e.mjs          # live end-to-end check against your deployment
```

Linux: the bridge is plain Node, but only a macOS service installer ships today. A tested systemd unit would be a welcome PR.

## License

MIT. See [LICENSE](LICENSE).
