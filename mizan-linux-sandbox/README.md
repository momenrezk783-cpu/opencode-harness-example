# Mizan Linux sandbox integration

This module is wired into the OpenCode Worker through `src/server.ts` and the
`MIZAN_DEV_SANDBOX` Durable Object binding in `wrangler.jsonc`.

## Runtime and isolation

- The Durable Object runs the Cloudflare sandbox shim at version 1.0.3; keep
  that version aligned with `@cloudflare/sandbox` in `package.json`.
- The container uses Node 22 and the `basic` instance profile.
- Container networking is enabled in the runtime configuration; actual connectivity depends on the deployment. Commands are bounded to 20 seconds and
  output is capped at 12,000 characters per stream.
- Workspace sync is limited to 200 UTF-8 text files, 256 KiB per file, and
  4 MiB total. Secret files, credentials, Git metadata, dependency folders,
  and build caches are excluded.
- The OpenCode plugin is registered only when `CODING_AGENT_AUTH_TOKEN` is
  configured. This token is an application bearer-token boundary, not a
  verified user identity or a replacement for Cloudflare Access.
- Each OpenCodeAgent Durable Object gets its own sandbox Durable Object name;
  the HTTP route requires an explicit `sandboxId` and does not share a global
  `default` container.
- Every `linux_exec` call must include `confirmed: true`. The direct
  `POST /sandbox/run` route requires both authentication and
  `confirmed: true`.

## Direct route contract

Send an authenticated JSON request containing `sandboxId`, `command`,
`confirmed: true`, and optionally `files`. The route scopes the container
by the supplied sandbox ID. Do not expose this route without a stronger
session-to-user ownership check and an appropriate Cloudflare Access policy.

## Validation

GitHub Actions runs the sandbox safety tests, Wrangler type generation,
TypeScript typecheck, Vite build, and Wrangler dry-run on the feature branch
and pull requests. Dependency lockfile reconciliation is performed in CI
before `npm ci`; no local Shellway/npm installation is required.
