# Mizan Coding — Project Memory

## Scope and operating constraints

- This repository is the Mizan Coding workspace; do not mix it with Mizan Voice or Mizan Portal.
- Preserve the existing OpenCodeHarness, `OpenCodeAgent` Durable Object class name, session lifecycle, WebSocket protocol, and current agent/tool behavior unless a verified requirement demands a change.
- Work in dedicated branches. Do not merge, open a PR, deploy, or change sensitive account settings without explicit approval.
- Do not add KV, D1, R2, or SQLite migrations without demonstrated need. Do not add an external AI provider without approval.
- Never place credentials in source, browser storage, logs, or chat. Use Wrangler secrets for server-side secrets.

## Verified baseline (2026-11-03)

- Runtime: Cloudflare Workers + Durable Objects; `OpenCodeAgent` is defined in `src/server.ts` and owns `Workspace`, `OpenCodeHarness`, Workers AI, session sockets, and lifecycle integration.
- Default model is currently hardcoded in `src/server.ts` and `src/client.tsx` as `@cf/moonshotai/kimi-k2.7-code`; model catalog fetching is disabled in OpenCode config.
- The current browser UI already supports chat, session navigation/creation, streaming transcript updates, abort, follow-up queueing, steering, and light/dark theme.
- `src/sockets.ts` already implements session snapshots, event fan-out, reattachment, and resync-related protocol behavior. The client uses `agents/react` `useAgent` for socket handling.
- `src/workspace.ts` supplies filesystem-like workspace tools and a sandboxed JavaScript `exec`; it is not a general shell or npm environment.
- `wrangler.jsonc` already binds Workers AI, Worker Loader, and the `OpenCodeAgent` Durable Object with its existing SQLite migration. Preserve these bindings and migration history.
- The README explicitly warns that browser-local object IDs are not authorization: anyone who obtains an ID can access that Durable Object. A real authorization boundary is not implemented in the inspected source.
- No `CODING_AGENT_AUTH_TOKEN`, file explorer/editor/task board, model-selection policy, or paid-model approval UI was found in the inspected files.
- No package lockfile or installed `node_modules` directory was present at inspection time; `package.json` defines `npm run typecheck` and `npm run build`, but dependency installation did not complete in this environment.

## Agreed product direction

- Deliver changes phase by phase, one coherent feature at a time; run typecheck and build after each phase and record verified outcomes.
- Planned interface direction: sessions and file explorer in a sidebar, chat in the center, code editor in a separate panel, and task/roadmap statuses.
- Prefer Monaco only if it integrates cleanly with the current Vite/SPA setup; otherwise evaluate CodeMirror 6.
- Model management should support Free First, Best Available Free, and Manual Selection, with paid-model approval and persistence in Durable Object storage.
- Model routing should be extensible by provider name, base URL, model IDs, auth type (Bearer/API-Key/None), and free/paid classification; begin with Workers AI and leave room for future providers without enabling unapproved providers.
- GPT OSS is a proposed paid fallback, but its exact Workers AI model ID (for example, 20B vs 120B) is not yet selected. Do not configure or activate it until the user confirms the exact ID and paid-use policy.
- A future shared project-memory location is `/workspace/.mizan/project-memory.md` inside the agent workspace; this repository file is the current source-controlled handoff record, not proof that cross-client MCP/API memory synchronization exists.
- WebSocket resilience goals include heartbeat/ping-pong, reconnection backoff, offline queueing, and transcript/pending-operation resynchronization; inspect existing `useAgent` behavior before adding overlapping mechanisms.

## Next implementation steps

1. Resolve the server/client authentication contract and verify supported request/header handling before adding `CODING_AGENT_AUTH_TOKEN`; never expose the secret to browser code.
2. Inspect OpenCodeHarness and Durable Object storage APIs before implementing provider/model configuration persistence.
3. Confirm the GPT OSS model ID and paid approval semantics before enabling fallback behavior.
4. Implement the first approved feature on a dedicated branch, then run `npm run typecheck` and `npm run build` with dependencies installed.

## Model Router phase (2026-11-03)

- Added `src/model-router.ts`: provider/model metadata, `bearer` / `api-key` / `none` auth modes, provider adapter contract, adapter registration, model resolution, `manual` / `free-first` / `best-available-free` policies, and a paid-model approval guard. Provider adapters supply their own OpenCode plugin and model resolver; no credentials are stored in router config.
- Integrated the router into `OpenCodeAgent` without changing the Durable Object class, harness lifecycle, sockets, workspace tools, or migrations. The browser model label now tracks the new default.
- The initial registered adapter is Workers AI. Default changed to `@cf/zai-org/glm-4.7-flash`; `@cf/moonshotai/kimi-k2.7-code` remains catalogued as paid and is blocked unless paid-model approval is enabled. Cloudflare documentation confirms GLM-4.7-Flash supports function calling and is among models available on Workers Free; Kimi K2.7 Code requires Workers Paid or prepaid AI Gateway credits. Free-tier eligibility remains subject to Cloudflare's daily Neurons allocation and usage limits.
- GPT OSS remains intentionally unconfigured pending the user's exact model ID and approval policy. The adapter contract supports adding future providers, but no third-party provider adapter, provider-settings UI, runtime config mutation, or DO persistence has been implemented in this phase.
- Validation: `git diff --check`, `npm run typecheck` (`tsc --noEmit`), and `npm run build` (`vite build` for both Worker and client) all passed after restoring a clean dependency install (`npm ci --ignore-scripts --legacy-peer-deps`), adding `@babel/core` (`^8.1.0`) to `devDependencies` for `@rolldown/plugin-babel`, and aligning `@phosphor-icons/react` icon imports in `src/client.tsx`. No PR, merge, deployment, or sensitive setting change.
- Security follow-up discovered during repository inspection: tracked `.opencode.jsonc` previously contained a hard-coded GitHub personal access token in the remote GitHub MCP Authorization header (commit `6f492dd`) and has been replaced with `{env:GITHUB_TOKEN}` along with `permission.bash` allowlist/ask/deny rules. Treat the historical token as exposed and revoke/rotate it.

## Operational Tools, Model Router Persistence & Auth Boundary (2026-11-03)

- Added `src/github-tools.ts` (`mizan.operational-tools` plugin): read-only Cloudflare Worker inspection/analysis across the account (`cloudflare_list_workers`, `cloudflare_inspect_worker` with secret redaction, `cloudflare_analyze_worker`), read-only GitHub inspection (`github_read`, `github_list_files`, `github_get_diff`), and Safe Frame permission-gated (`confirmed: true`) mutating tools (`github_write`, `github_create_branch`, `github_create_pr`, `run_shell_command`, `wrangler_deploy`, `trigger_github_action`, `wrangler_secret_put`). Added `read_file` and `write_file` aliases and Safe Frame confirmation gating on `write`, `write_file`, `edit`, and `delete` in `src/workspace.ts`.
- Added Durable Object storage persistence (`mizan:model-router-config`) in `src/model-router.ts` and wired live `model_router` state + `set_model_policy` updates through `src/protocol.ts`, `src/sockets.ts`, `src/server.ts`, `src/use-opencode-session.ts`, and `src/client.tsx`.
- Added optional `CODING_AGENT_AUTH_TOKEN` boundary in `src/server.ts` (`Authorization: Bearer`, `X-Coding-Agent-Token`, or `HttpOnly` cookie via `POST /api/auth`).
- Validation: `npm run typecheck`, `npm run build`, and `git diff --check` all passed.

## GitHub Actions Auto-Deploy (2026-11-03)

- Added `.github/workflows/deploy.yml`: on push to `main` or `feat/mizan-model-router` (and manual dispatch), it installs with `npm ci --legacy-peer-deps --no-audit --no-fund`, runs `npm run typecheck`, then `npm run deploy`.
- Deploy credentials live in GitHub repository secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts:Edit) and `CLOUDFLARE_ACCOUNT_ID`; the workflow fails early with a clear message when either is missing.
- Runtime Worker secrets remain separate and persist across deploys: `GITHUB_TOKEN`, optional `GITHUB_ALLOWED_REPOS`, `CLOUDFLARE_API_TOKEN` (read-only for inspection), `CLOUDFLARE_ACCOUNT_ID`, and optional `CODING_AGENT_AUTH_TOKEN`.
- README local-run instructions now use npm (`npm install --legacy-peer-deps`, `npm run start`) to match `package-lock.json`.
- Status: workflow file and docs are committed locally only. No push, workflow run, or deployment has occurred because this environment has no GitHub or Wrangler credentials and the remote is private.
