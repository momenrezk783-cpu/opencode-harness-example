# Local terminal MCP

This server runs on the owner's computer and executes a command only after a person approves that exact command in the terminal running the server. It listens on `127.0.0.1` only; its random bearer token is kept in `~/.config/mizan-local-terminal/token` with mode 0600. Commands run as the current OS user. The initial working directory is confined to the configured root; an approved shell command can still access any files that OS user can access. Stdout/stderr are capped, execution times out after 60 seconds, and a disconnected or expired approval cannot start a command.

Start it in a real interactive terminal from the directory that the agent may work in:

```sh
node local-terminal-mcp/server.mjs
```

Leave that terminal open. Each proposed command and directory are displayed there; type `yes` to approve or anything else to decline. This program refuses to start without an interactive terminal. Do not share the token in chat or put it in the repository.

The hosted Cloudflare Worker cannot reach `127.0.0.1` on your computer directly. To connect it, provide an authenticated HTTPS tunnel to the local `/mcp` endpoint. A temporary `cloudflared tunnel --url http://127.0.0.1:8792` is suitable for a short test; for persistent operation use a named tunnel with access controls. Never bind this server to `0.0.0.0`.

Store the local server token in the Worker as a secret without displaying it, from a terminal that is authenticated to the correct Cloudflare account:

```sh
npx wrangler secret put MIZAN_LOCAL_TERMINAL_TOKEN < ~/.config/mizan-local-terminal/token
```

In the agent's External MCP Services screen, add the HTTPS tunnel URL ending in `/mcp`, and set the authentication environment variable name to `MIZAN_LOCAL_TERMINAL_TOKEN`. This is distinct from `MIZAN_MCP_AUTH_TOKEN`, which authenticates clients connecting to the hosted agent's own `/mcp` endpoint. Check the server's connection and approve a harmless `pwd` request locally before using it for work.

The local server and tunnel must stay running for access to your computer. The agent's Cloudflare Linux sandbox is a separate environment and does not automatically see files on this machine.
