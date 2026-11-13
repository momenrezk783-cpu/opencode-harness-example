# FOLLOW_UP

Added a safe, opt-in add-on bundle for the agent without altering the existing runtime or tool contracts.

Completed:
1. Added a focused skill bundle under `.opencode/skills/`:
   - `repo-inspect`
   - `safe-patch`
   - `secure-agent-gate`
   - `worker-diff-guard`
2. Added a staged Linux sandbox add-on under `mizan-linux-sandbox/`:
   - `Dockerfile`
   - `src/linux-sandbox-safety.js`
   - `src/linux-sandbox-safety.d.ts`
   - `src/linux-sandbox.ts`
   - `test/linux-sandbox-safety.test.js`
   - `README.md`
3. Kept the existing app files untouched, including:
   - `src/server.ts`
   - `src/workspace.ts`
   - `src/github-tools.ts`
   - `wrangler.jsonc`
   - `package.json`
   - current OpenCode tool APIs and behavior
4. Preserved the original sandbox API pattern from the Opencodemine implementation, including the `MizanDevSandbox.runCommand(commandValue, incomingFilesValue)` contract and the exported safety helpers.

Important status:
- This is intentionally not active in the app yet.
- There is no automatic wiring into the current Durable Object runtime, Wrangler config, or tool registry.
- The sandbox remains an isolated opt-in layer until the project decides on the exact auth boundary and deployment config.

Why this stage exists:
- It gives the agent a safer and more capable tool bundle without breaking the current working setup.
- It keeps the incoming OpenCode/Mizan logic separate from the existing harness code until we explicitly decide to integrate it.

Next continuation tasks for the AI assistant:
1. Decide the actual access model for the Linux sandbox in this repo.
   - Do not copy the hard-coded Mizan owner email from Opencodemine.
   - Add a verified user/owner check suitable for this app.
2. Wire the sandbox as an additional plugin/tool instead of replacing the existing tools.
   - Keep existing `workspacePlugin` and `createOperationalToolsPlugin` behavior intact.
   - Add a new optional tool such as `linux_exec` only after explicit authorization.
3. Update the runtime configuration:
   - add the required dependency for `@cloudflare/sandbox` if needed
   - ensure lockfile consistency
   - update `wrangler.jsonc` with the container binding and Durable Object migration if the target runtime supports it
4. Update `env.d.ts` / `Env` types if the sandbox class is registered in the Worker.
5. Validate with:
   - `npm install` / `npm ci`
   - `npm run typecheck`
   - relevant tests for the sandbox safety logic
   - a deployment dry-run check if the environment supports it

Do not remove or rename existing tools during the integration. The design goal is additive integration only.


Fixed the Cloudflare Worker dependency-install failure on `main` by adding a repository `.npmrc` with `legacy-peer-deps=true`, aligning Cloudflare's `npm ci` behavior with the lockfile strategy already used by GitHub Actions. The push triggered the existing Cloudflare deployment workflow; verify its result before treating the Worker update as deployed.


Release-readiness review (2026-11-04) was recorded on branch `docs/sandbox-release-readiness-2026-11-04`: the supplied 53-entry ZIP passed integrity checks, and its key manifest, lockfile, runtime, Wrangler, sandbox, and workflow files match `main`; `package.json` and the lockfile agree, including `@cloudflare/sandbox@1.0.3`. GitHub Linux sandbox CI and the subsequent Cloudflare deployment from `main` both succeeded at commit `dbd97b23841567adbd00a028358afaf5771fd983`; the Shellway device was offline, so the separate local worktree could not be re-read. `CODING_AGENT_AUTH_TOKEN` is a shared bearer-secret gate rather than verified per-user identity or sandbox ownership, so retain a trusted single-user boundary or add identity-bound authorization before multi-user exposure; no PR was opened and no merge was made.

MCP client foundation (2026-11-05): PR #10 on branch `feat/mizan-remote-mcp-client` was merged by the user; Mizan remains an outbound Remote MCP client only, with OAuth credential handling and per-user authorization still unfinished.
Workspace UI (2026-11-05): Branch `feat/mizan-workspace-file-browser`, PR #11, adds a browser over the existing Durable Object Workspace, closable text-file tabs, and bounded composer attachments under `/workspace/uploads`, preserving MCP, model routing, sessions, and agent tools. GitHub Actions run #42093539973 passed all steps: Linux sandbox safety tests, Typecheck, Docker image build, Worker build, and Wrangler dry-run; PR #11 remains a draft and no merge or production deployment was performed.

UI follow-up (2026-11-05): PR #11 was merged to `main` as `e70d6d5` and Cloudflare deployment run #18 succeeded; Linux Sandbox CI runs #36 and #37 also passed. Continued on `feat/mizan-ui-polish-mobile` and opened draft PR #12 to defer transcript loading until explicit chat selection, keep the header visible, make the sidebar a true overlay drawer, and apply terminal typography; CI is pending and no merge or deployment was performed.

MCP connectivity deployment (2026-11-10): Branch `work/mcp-connectivity`, code commit `9043377`, was deployed successfully to the Cloudflare Worker by workflow run #42779568944; dependency install, TypeScript check, build, container image preparation, and Wrangler deployment all passed. The public Microsoft Learn Remote MCP server is seeded only when a workspace has no saved MCP configuration; live unauthenticated HTTP smoke checks redirect to Cloudflare Access, so an authenticated in-app tool invocation remains to be verified. No PR or merge was created; for lowest cost, use built-in Workspace/agent tools first and treat the already-configured Linux Sandbox as optional because container execution may incur Cloudflare usage charges.


MCP bridge (2026-11-10): On branch `feat/mizan-mcp-bridge`, PR #15 adds a bearer-protected `/api/mcp` bridge to the existing Cloudflare OpenCodeHarness/Workspace and exposes 10 Mizan tools; Microsoft Learn auto-seeding was removed. MCP tests 7/7, diagnostics/subagent tests 6/6, Linux sandbox safety tests 5/5, Worker typecheck/build/Wrangler validation all passed in Actions run #42784451375, and the Cloudflare preview build passed; no merge or production deploy was performed. The local Mizan MCP proxy runs password-protected on `127.0.0.1:8765`, but upstream requests still receive HTTP 302 from Cloudflare Access; next step is a narrowly scoped Access service-token policy for `/api/mcp`, the matching Worker secret, then explicit approval before production deployment.


Worker deployment diagnosis (2026-11-13): GitHub Actions run #42 on `main` (commit `4f6ba40`) fails at `npm ci` because that commit rewrote the top of `package-lock.json` with `package.json` metadata and removed the required `lockfileVersion`, `requires`, and `packages` structure; the preceding run #41 separately showed `@cloudflare/sandbox@1.0.3` missing from the previously valid lockfile. Typecheck and deployment were skipped, and Cloudflare's latest active 100% Worker deployment remains dated 2026-11-12 06:38 UTC (latest successful deploy workflow #30); next step is to regenerate the lockfile from the current `package.json`, verify `npm ci` and typecheck/build, then review deployment dry-run before any deploy. Recorded on branch `diagnostics/worker-deploy-2026-11-13`; no PR, merge, code fix, or production deployment was performed.
Worker deploy fix (2026-11-13): Repaired `package-lock.json` directly on `main` by restoring lockfileVersion 3 and its package graph, retaining the current manifest dependency sets, and adding the missing `@cloudflare/sandbox@1.0.3` package record with its `aws4fetch@1.0.20` and `zod@4.6.7` dependencies. Commit `0eb486e5fd2c8d82dce330ff485d6228389508b3`; GitHub Actions deployment verification is pending, and no application code or Cloudflare settings were changed.

Worker deploy diagnosis (2026-11-13): Deployment run #43 passed `npm ci`, typecheck, and Vite build but failed at Wrangler with Cloudflare error 10074 because the current `wrangler.jsonc` retains only migration `v1` while the previously deployed configuration included `v2` (`MizanDevSandbox`); Wrangler warns that deployed tag `v2` is missing and then attempts to reapply `OpenCodeAgent`'s `new_sqlite_classes` migration. Compared with the last successful configuration at `dbd97b2`, the current uploaded config dropped the `v2` migration and container/binding declarations; no fix or deployment was made during this diagnosis.

Worker migration repair (2026-11-13): Restored only the historical `v2` migration record for `MizanDevSandbox` in `wrangler.jsonc`, preserving the current Worker bindings, routes, and application changes without reactivating the sandbox; commit `db8e540603f477e52b9ac701baf713ac59312c34` on `main`. The existing push-triggered Cloudflare deployment workflow was triggered; verify its result before treating the Worker as deployed.
Worker class-export repair (2026-11-13): The first migration-only fix exposed Cloudflare error 10064: existing `MizanDevSandbox` objects still require that class to be exported by the Worker. Re-exported the existing implementation from `mizan-linux-sandbox/src/linux-sandbox.js` without restoring the sandbox binding, route, or plugin; commit `0a7978a7a2f7b7c27e0d2f1018dcd2560c51f085` on `main`, deployment verification pending.

Version comparison (2026-11-13): Compared current `main` (8e1c305) with the last pre-overwrite deployed snapshot `e850943` (2026-11-12): current `src/server.ts` registers only Workspace and operational tools, dropping Adaptive Prompt, Diagnostics, Subagents, Linux Sandbox, and the Mizan MCP manager plugins; it also removes `/api/mcp`, `/api/mcp/diagnostics`, and `/sandbox/run`, while `wrangler.jsonc` and `env.d.ts` lose the Linux Sandbox container/binding/type declarations. `src/mcp.ts` was replaced from the authenticated 10-tool Mizan MCP bridge/remote-server manager with a standalone `/mcp` endpoint exposing two OpenCode tools; GitHub/Cloudflare operational tools and the implementation files for diagnostics, subagents, and Linux Sandbox remain in the tree but are not all wired into the active Harness. Audit only: no application behavior was restored or changed; next step is to agree the additive restoration scope, preserving the newer standalone `/mcp` endpoint and current UI/config changes.
Harness tool restoration (2026-11-13): On `restore/missing-harness-tools-2026-11-13`, restored Adaptive Prompt with its Workspace system-prompt integration, Diagnostics, Subagents, optional Linux Sandbox, and the latest Mizan Remote MCP Manager without Microsoft Learn auto-seeding. Reconnected the authenticated ten-tool `/api/mcp` bridge and its Durable Object RPCs (each explicitly starts the OpenCode lifecycle) while preserving Antigravity's separate `/mcp` endpoint/RPCs and terminal MCP client; restored sandbox container/binding/type declarations and protected sandbox/diagnostics routes. Draft PR #18 is open; GitHub Actions validation is pending, with no merge or production deployment performed.
