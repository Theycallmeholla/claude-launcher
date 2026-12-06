# claude-launcher

**Start and reopen Claude Code sessions on your computer from the Claude app on your phone, with the Desktop app closed, through a connector that can't run commands itself.**

Ask Claude: *"start a Claude Code session in my-app"*. A few seconds later a fresh session is running on your computer and waiting for you under **Code** in the Claude app. Pick up a recent conversation the same way: *"what was I doing in my-app? resume the login fix one."*

No tunnel, no domain, no open ports, no VPN. Your computer makes one outgoing connection to a tiny Cloudflare Worker that runs free on your own account.

![Asking Claude what I was working on, then resuming that session](docs/demo.gif)

> Not affiliated with or endorsed by Anthropic. It drives the official `claude` CLI and its documented Remote Control feature.

## Do you need it?

Maybe not. Anthropic's own tools already cover a lot of this, so check them first:

- **Claude Desktop app:** in **Settings → Code**, turn on **Let your phone and claude.ai start sessions here** and add your folders. From the phone you can then start a session on your computer, and that session can find an old conversation and reopen it for you (it runs `claude --bg --resume`). This works only while the Desktop app is open.
- **Terminal:** `claude remote-control` in a folder lets the phone start sessions in that folder until you stop it. See [Remote Control](https://code.claude.com/docs/en/remote-control).

claude-launcher is for when you want:

- **The Desktop app closed.** A small background service does the work.
- **A connector with no shell.** The chat that uses the connector can do seven fixed things inside folders you chose, and can't run commands on your computer itself. The sessions it starts are ordinary Claude Code sessions: once you type into one, it can run commands under that folder's Claude Code permission settings, exactly as if you had started it at your desk. (The Desktop route works the same way for its sessions.)
- **To just ask.** Plain words in any Claude chat, without knowing which commands to run.

It's a custom connector for Claude with seven tools:

| Tool | What it does |
|---|---|
| `status` | Is the computer online? Is Claude Code signed in, and when does that sign-in end? |
| `list_folders` | Your project folders, most recently used first, with git branch and whether Claude Code trusts them |
| `recent_sessions` | Your most recent conversations (up to 25): title, folder, first message, branch, running now or not |
| `start_session` | Start a new, empty session in a folder |
| `resume_session` | Reopen a past conversation with its history |
| `list_sessions` | Background sessions running now |
| `stop_session` | Stop a session started from the phone (the conversation is kept) |

## Quick start

You need:

- **A Mac** that is on and awake when you want to start a session. While it sleeps, the tools answer "can't reach the computer".
- **Node 22 or newer.**
- **Claude Code**, signed in with a **Pro, Max, Ultra, Team or Enterprise** plan. Remote Control doesn't work with API keys. On Team and Enterprise, an Owner has to turn Remote Control on in the Claude Code admin settings first.
- **A free Cloudflare account** (the Worker runs on the free plan).
- **The Claude app** on your phone, signed in to the same account.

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

The connector can start processes on your computer, so it's locked down on purpose. Two layers, with different rules:

- **The connector** (what a Claude chat can call): seven fixed tools, no shell, no way to type into a session. Everything below is about this layer.
- **The sessions it starts:** normal Claude Code sessions. When you type into one from the app, it runs commands and edits files under that folder's Claude Code [permission settings](https://code.claude.com/docs/en/permissions), the same as at your desk. The connector doesn't loosen or tighten them.

- **Sessions start empty.** There is no way to send a first prompt. If a web page or email tricks Claude into calling `start_session` or `resume_session`, the result is an idle session waiting for you (tested: even a conversation cut off mid-answer comes back idle). One thing does run on start: the folder's own Claude Code setup, such as its hooks and MCP servers, exactly as if you had typed `claude` there. Only list folders whose project settings you trust.
- **Folders are fenced.** Sessions only start inside the folders you list. Paths are checked after following symlinks, and `..` and hidden folders are refused, including a normal-looking symlink that points into a hidden folder.
- **Claude Code's own trust prompt still applies.** A folder Claude Code hasn't trusted is refused, and the connector tells you to trust it from a terminal. It never trusts folders for you.
- **Only Claude can sign in.** Client registration accepts only Claude's own callback address (`https://claude.ai/api/mcp/auth_callback`), so a look-alike app can't collect your passphrase. Set `ALLOWED_REDIRECT_URIS` on the Worker to allow others.
- **Sign-in:** OAuth with PKCE. The Worker stores only a SHA-256 hash of the passphrase, compares it in constant time, and allows 10 tries per IP per 15 minutes. Sign-up and the sign-in page are rate-limited too, so strangers can't use up your account's free KV allowance. The plain passphrase stays on your computer in `passphrase.txt` so you can read it when adding the connector.
- **Bridge secret:** 256-bit, sent only in the WebSocket header, compared in constant time, never put in the environment `claude` runs with. `config.json` and `passphrase.txt` are readable only by your user (mode 0600). Anything that runs as you can still read them, Claude Code sessions included, so a session you don't trust could take them. If that happens, revoke access (below).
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
- **`recent_sessions` only sees the newest 25 conversations**, with no search by date or topic. If you run a lot of sessions (or automated ones), last week's work may not be in that list. A Claude Code session on the computer can search all of them; give `resume_session` the id it finds.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Can't reach the computer" | `node scripts/service.mjs status`, then `node scripts/service.mjs logs` |
| "Claude Code doesn't trust …" | Run `claude` once in that folder from a terminal and accept |
| Session doesn't show in the app | Turn on Remote Control for all sessions in `/config` |
| New tools don't show in Claude | Disconnect and reconnect the connector |
| Right passphrase refused just after setup | A new passphrase can take a minute to reach Cloudflare. Wait, then sign in again |
| Sign-in says too many tries | Wait 15 minutes (it counts every try from your network) |
| "Too many requests" while adding the connector | Sign-up and the sign-in page have daily caps that protect your free Cloudflare allowance. Someone hammering your Worker's URL can use them up; wait up to a day, or redeploy under a new Worker name |

## Revoke access

Changing the passphrase doesn't sign out a connector that's already added. To cut off every client at once:

```sh
cd worker
npx wrangler kv key list --binding OAUTH_KV --remote -c wrangler.local.jsonc > keys.json
npx wrangler kv bulk delete keys.json --binding OAUTH_KV --remote -c wrangler.local.jsonc
rm keys.json ~/.config/claude-launcher/passphrase.txt
cd .. && node scripts/setup.mjs   # makes and installs a new passphrase
```

To replace the bridge secret too, delete `bridgeSecret` from `config.json` before running setup. Then add the connector in Claude again.

## Uninstall

```sh
node scripts/service.mjs uninstall
cd worker && npx wrangler delete -c wrangler.local.jsonc
rm -rf ~/.config/claude-launcher
```

Then remove the connector in claude.ai. The Worker's KV namespace (`<name>-oauth`) stays behind; delete it in the Cloudflare dashboard or with `npx wrangler kv namespace delete`.

## Development

```sh
npm test                      # bridge unit tests (node:test, no dependencies)
cd worker && npm run check    # type-check the Worker
node scripts/e2e.mjs          # live end-to-end check against your deployment
```

Linux: the bridge is plain Node, but only a macOS service installer ships today. A tested systemd unit would be a welcome PR.

## License

MIT. See [LICENSE](LICENSE).

Built by [Cursive Media](https://cursivemedia.com). We build private connectors like this one for businesses that want Claude to reach their own systems safely.
