# OpenCode harness

An experimental example that runs [OpenCode v2](https://opencode.ai/v2/docs/build/sdk/cloudflare/)
(`@opencode/sdk/workerd`) inside a Durable Object. `OpenCodeHarness` comes
from `agents/harness/opencode`, and the Workers AI provider from
`agents/models/opencode`. Both entry points are experimental and will change.
This example is the only documentation for them for now.

## What it shows

- **`OpenCodeHarness`**, a Lifecycle capability with the same interface as
  `PiHarness`: `harness.prompt()`, `harness.submit()`, `harness.sessions`,
  `harness.session(id)`. Each session also has `history()`, `events()` and
  `log()`. A factory opens OpenCode:

  ```ts
  readonly harness = new OpenCodeHarness({
    opencode: ({ storage }) =>
      OpenCodeWorkerd.create({ storage, plugins: [...this.modelRouter.plugins] }),
    defaults: { model: this.modelRouter.defaultModel }
  });
  ```

- **Session events.** `session.events()` returns a snapshot of the session
  and then its events, the same kinds `PiHarness` reports: `run_start` and
  `run_end`, `operation_start` and `operation_end` (with the result `wait()`
  returns), `message_start` and `message_end`, `text_delta`,
  `reasoning_delta`, `tool_start` and `tool_end`, and a few more. OpenCode's
  own events stay available from `session.log()`, durable and resumable by
  sequence number.

  ```ts
  const stream = await harness.session(id).events();
  render(stream.snapshot);
  stream.start((events) => events.forEach(apply));
  // later
  await stream.stop();
  ```

- **Storage.** The `storage` the factory gets keeps OpenCode's tables under
  an `opencode_` prefix in the object's SQLite database, so they don't
  collide with the SDK's or yours. OpenCode has no option for this yet
  ([anomalyco/opencode#53577](https://github.com/anomalyco/opencode/issues/53577)),
  so the harness rewrites OpenCode's SQL.
- **The wake.** Each session gets one Lifecycle job. The job waits while the
  session runs and completes once the session is idle. If the object is
  evicted or crashes mid-turn, the job's alarm restarts it, OpenCode resumes
  the turn, and the job waits again. This works with no client connected.
- **Hibernation.** An open OpenCode runs background timers that keep the
  object in memory. The harness closes OpenCode 30 seconds after its last
  use, once nothing is running, and reopens it on the next call.
- **`createAI` from `agents/models/opencode`.** Cloudflare's models as an
  OpenCode plugin, over the `AI` binding: Workers AI ids, AI Gateway catalog
  ids (`anthropic/claude-opus-4.8`) and dynamic routes, with no account id or
  API token.
- **App glue that isn't part of the harness.**
  - `sockets.ts` puts sessions on `WebSockets`. Each socket gets a snapshot
    of the transcript. While a session runs, one stream from
    `session.events()` fans its events out to every socket on it, and the
    stream stops when the session is idle.
  - `workspace.ts` replaces OpenCode's file and shell tools, which have
    nothing to run on in Workers, with the Workspace tools from
    `@cloudflare/computer`: `read`, `write`, `edit`, `delete`, `ls`, `find`
    and `grep` over files in the object's storage, and `exec`, which runs
    JavaScript in a Worker Loader isolate and can clone with git.

## Run locally

```sh
npm install --legacy-peer-deps
npm run start
```

The example uses the remote Workers AI binding, which may incur Workers AI
usage. It needs no API key. If your Wrangler login can see more than one
account, set `CLOUDFLARE_ACCOUNT_ID` when starting.

Each browser gets its own Durable Object, named by a random id kept in
`localStorage`. That id is the only thing standing between one browser's
chats and another's: anyone who has it can read and use them. A real app
routes to an object the user is authorized for, and puts quotas on prompts:
this example only caps a prompt at 100,000 characters. OpenCode adds
about 3.7 MB (gzip) to the Worker, so deploying needs the Workers Paid plan.

## Deploy

Pushing to `main` or `feat/mizan-model-router`, or running the **Deploy to
Cloudflare** workflow manually, builds and deploys the Worker through
`.github/workflows/deploy.yml`.

Add these repository secrets under **Settings → Secrets and variables →
Actions**:

- `CLOUDFLARE_API_TOKEN`: API token with **Workers Scripts:Edit** and access
  to the account.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account id.

Runtime secrets are separate from the deploy credentials and persist across
deployments. Set them once in Cloudflare, for example with
`npx wrangler secret put GITHUB_TOKEN`:

- `GITHUB_TOKEN` and optional `GITHUB_ALLOWED_REPOS` for the GitHub tools.
- `CLOUDFLARE_API_TOKEN` (a read-only token) and `CLOUDFLARE_ACCOUNT_ID` for
  the Worker analysis tools.
- optional `CODING_AGENT_AUTH_TOKEN` for the `/agents/*` auth boundary.

For a local deploy, run `npm install --legacy-peer-deps` once, then
`npx wrangler login` and `npm run deploy`.

## What to try

- `Write a haiku about Durable Objects to /workspace/haiku.txt, then read it back.`
- `Clone https://github.com/octocat/Hello-World into /workspace/hello, then show its git log.`
- `Fetch https://example.com and tell me the page's title.`
- While a turn runs, press Enter to queue a follow-up, Steer to join the
  running turn, or Stop to interrupt it.
- Reload mid-turn: you get the transcript so far, and the rest streams in.
- Open the same page in two tabs: both follow the session live.
- Create sessions from the sidebar. They run independently and in parallel.

## What OpenCode can't do here

OpenCode's Workers profile has no filesystem, shell or terminal, so those
tools are removed. `workspace.ts` adds its own through an OpenCode plugin.
By default OpenCode wraps plugin tools in its `execute` code-mode tool;
`options: { codemode: false }` offers each one to the model by name.

There's no shell: `exec` runs JavaScript modules only, with no npm.

The OpenCode CLI can't attach to a session here yet. OpenCode doesn't
expose its in-process HTTP handler
([anomalyco/opencode#54803](https://github.com/anomalyco/opencode/issues/54803),
tracked in [#2567](https://github.com/cloudflare/agents/issues/2567)).

On boot, OpenCode's local provider plugins (Ollama, LM Studio, vLLM) try to
reach `127.0.0.1`. Those requests fail harmlessly.

If a turn is cut off by a restart, OpenCode keeps only the text it had
already committed. It resumes with a note to the model to continue, and the
model sometimes starts over or wraps up early.

## Vite

`vite.config.ts` stubs one file inside `effect`, which OpenCode is built on:
the Scalar API reference UI, which Vite's import analysis can't parse and
OpenCode never serves here. Wrangler builds the Worker without the stub.

## Remote MCP (Google Antigravity)

Set the MCP bearer secret, then deploy using Node.js 22.18+ (required by
the existing build dependencies):

```sh
npx wrangler secret put MCP_AUTH_TOKEN
npm run deploy
```

Paste the following into Antigravity's `mcp_config.json`, replacing the
Worker URL with the deployed URL and the token with the secret you entered:

```json
{
  "mcpServers": {
    "opencode": {
      "serverUrl": "https://opencode-harness-example.<YOUR_WORKERS_SUBDOMAIN>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

`/mcp` uses the SDK's Workers-compatible Web Standard Streamable HTTP
transport. Every request requires the bearer token, including GET and DELETE.
POST handles initialization, tool listing, and tool calls. This transport is
stateless: authenticated GET and DELETE return 405 because there is no
standalone SSE stream or MCP transport session to close. OpenCode sessions
are durable and independent of MCP connections.

`run_opencode_task` takes `prompt` and an optional `sessionId`, waits for
`session.prompt()` to finish, and returns JSON text with `sessionId`,
`operationId`, `status`, `reason`, and `output`. Reuse the returned ID for
follow-ups. `get_opencode_session_status` takes `sessionId` and returns
`busy`, pending operations, and message history. All MCP callers share the
Durable Object named `mcp` and its workspace. This is separate from objects
opened under other names by the browser UI. The MCP token is independent
of `CODING_AGENT_AUTH_TOKEN`.

Long tasks keep the HTTP tool call open until completion. If the client
times out, it may disconnect while OpenCode continues; use the status tool
with a known session ID to inspect progress. Avoid blindly retrying timed-out
prompts, since a new call submits a new operation.

### Connecting the agent to your terminal

The agent can optionally connect outward to your existing terminal MCP server
using OpenCode's native remote MCP support. The local `mizan-mcp` process
must expose Streamable HTTP through an HTTPS URL reachable from Cloudflare
(for example, through a tunnel). A local stdio process or `localhost` URL
cannot be reached from the deployed Worker.

Configure these secrets and redeploy:

```sh
npx wrangler secret put MIZAN_MCP_URL
npx wrangler secret put MIZAN_MCP_AUTH_TOKEN
npm run deploy
```

Use the server's full HTTPS MCP endpoint for `MIZAN_MCP_URL` and its bearer
token for `MIZAN_MCP_AUTH_TOKEN`. These authenticate the outgoing terminal
connection and are separate from the incoming `MCP_AUTH_TOKEN`.
When configured, the agent sees the terminal server's tools under
`mizan_terminal`; they operate on your machine's files, while the existing
Workspace tools operate on the Durable Object's separate virtual files.
Without these settings the terminal connection is disabled. The existing
server's location, transport, authentication, and tool behavior must be
verified before this connection can be activated.

## Model routing

`src/model-router.ts` separates model policy and provider metadata from the
OpenCode session/socket layer. Provider adapters expose a stable provider ID,
an OpenCode plugin, and a model resolver; `createModelRouter` accepts an
adapter list so additional providers can be plugged in without changing the
session lifecycle. Provider configuration records a base URL, auth type
(`bearer`, `api-key`, or `none`), model IDs, billing classification, and
optional model priority. Credentials are deliberately not stored in this
configuration.

The initial adapter is Cloudflare Workers AI. The default is
`@cf/zai-org/glm-4.7-flash`, which supports function calling and is eligible
for Workers Free (subject to the daily Neurons allocation and usage limits);
`@cf/moonshotai/kimi-k2.7-code` requires Workers Paid or prepaid AI Gateway
credits, is marked paid, and is not selected without paid-model approval. `manual`, `free-first`, and
`best-available-free` selection policies are represented in the router.
GPT OSS is intentionally not registered until its exact model ID and paid
approval policy are confirmed.

This phase establishes the provider-adapter and routing core, Durable Object
storage persistence (`mizan:model-router-config`), and interactive browser UI
controls for policy (`free-first`, `best-available-free`, `manual`), model
selection, and paid-model approval.

## Operational, Cloudflare Worker Analysis & GitHub Tools (Safe Frame)

`src/github-tools.ts` and `src/workspace.ts` enforce a **Safe Frame** policy:
read, inspection, and analysis tools run freely (with secret values redacted),
while any edit, branch creation, PR, shell execution, deployment, or secret
mutation strictly requires explicit user permission (`confirmed: true`).

- **Cloudflare Workers Account-Wide Inspection & Analysis (Read-Only):**
  `cloudflare_list_workers`, `cloudflare_inspect_worker` (redacting secret/plain
  values as `[REDACTED_IN_SAFE_FRAME]`), and `cloudflare_analyze_worker`
  (auditing one or all Workers in `CLOUDFLARE_ACCOUNT_ID` for compatibility
  dates, `nodejs_compat`, observability, and binding security).
- **GitHub Tools:** Read-only `github_read`, `github_list_files`, and
  `github_get_diff`; permission-gated `github_write`, `github_create_branch`,
  and `github_create_pr` (`confirmed: true`), backed by `GITHUB_TOKEN` and
  optional `GITHUB_ALLOWED_REPOS`.
- **Allowlisted & Confirmed Shell Tool:** `run_shell_command` enforces a strict
  command allowlist (`ls`, `cat`, `pwd`, `git`, `npm`, `wrangler`), blocks
  destructive commands (`rm`, `sudo`, system file paths, shell injection), and
  requires explicit user confirmation (`confirmed: true`) before running.
- **Deployment Tools:** `wrangler_deploy`, `trigger_github_action`, and
  `wrangler_secret_put` (all gated by `confirmed: true`).
- **Workspace Tools:** `read`, `read_file`, `ls`, `find`, and `grep` run
  read-only; mutating tools (`write`, `write_file`, `edit`, `delete`) require
  `confirmed: true`.
- **Optional Auth Boundary:** When `CODING_AGENT_AUTH_TOKEN` is configured on
  the Worker, `/agents/*` requests require a matching `Authorization: Bearer`,
  `X-Coding-Agent-Token` header, or `HttpOnly` cookie obtained via
  `POST /api/auth`.
