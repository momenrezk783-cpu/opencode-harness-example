# Mizan Coding — Project Memory

## Verified baseline (2026-11-08)

- Runtime: Cloudflare Workers + Durable Objects; `OpenCodeAgent` is defined in `src/server.ts` and owns `Workspace`, `OpenCodeHarness`, Workers AI, session sockets, and lifecycle integration.

- **Auth Gate**: IMPLEMENTED in `src/server.ts` with multiple authentication methods:
  - `Authorization: Bearer` header
  - `X-Coding-Agent-Token` header
  - HttpOnly cookie via `POST /api/auth`
  - Protected routes: `/agents/*`, `/api/mcp/diagnostics`, `/sandbox/run`

- Default model is currently hardcoded in `src/server.ts` and `src/client.tsx` as `@cf/moonshotai/kimi-k2.7-code`; model catalog fetching is disabled in OpenCode config.

- The current browser UI already supports chat, session navigation/creation, streaming transcript updates, abort, follow-up queueing, steering, and light/dark theme.

- `src/sockets.ts` already implements session snapshots, event fan-out, reattachment, and resync-related protocol behavior. The client uses `agents/react` `useAgent` for socket handling.

- `src/workspace.ts` supplies filesystem-like workspace tools and a sandboxed JavaScript `exec`; it is not a general shell or npm environment.

- `wrangler.jsonc` already binds Workers AI, Worker Loader, and the `OpenCodeAgent` Durable Object with its existing SQLite migration. Preserve these bindings and migration history.

- The README explicitly warns that browser-local object IDs are not authorization: anyone who obtains an ID can access that Durable Object. A real authorization boundary is implemented via `CODING_AGENT_AUTH_TOKEN` and multiple auth headers.

- Code implementation complete (`src/server.ts`), needs secret configuration via `wrangler secret put`.

## Authentication Configuration (2026-11-08 - Documentation Complete)

**Status**: Code implementation complete (`src/server.ts`), needs secret configuration

### Required Secrets
To enable the auth gate and ChatGPT Action integration, the following must be configured:
- **`CODING_AGENT_AUTH_TOKEN`** — Shared secret for all `/agent/*`, `/api/*`, and WebSocket routes (matching wrangler secret binding and ChatGPT Action shared secret)
- **`CF_API_KEY`** — Cloudflare API token (required for Cloudflare account tools)
- **`CF_ACCOUNT_ID`** — Cloudflare account identifier (required for API calls)

### Local Development (.dev.vars)
Create a `.dev.vars` file in the harness root:
```bash
CODE_AGENT_AUTH_TOKEN=your-secure-random-token-here
CF_API_KEY=your-cloudflare-api-token
CF_ACCOUNT_ID=your-account-id
```

### Production Secrets (wrangler secret put)
```bash
cd opencode-harness-example

# Configure auth token
wrangler secret put CODING_AGENT_AUTH_TOKEN
# Enter your secure token when prompted

# Configure Cloudflare tools
wrangler secret put CF_API_KEY
wrangler secret put CF_ACCOUNT_ID
```

### Secure Token Generation (Use openssl or a password manager)
```bash
echo "$(openssl rand -base64 32)"  # Example: generates a 44-character random string
```

### Verification
After configuration:
1. Run `wrangler dev` to start the harness
2. Access `/agent/*` routes — they should respond with `401 Unauthorized` without token
3. Provide token via URL param (`/agent/.../workspace?token=...`) or header (`Authorization: Bearer <token>`)
4. Routes should now respond successfully with the configured token

### Example Auth Implementation (from `src/server.ts`)

**Auth method validation function**:
```typescript
function isAuthorizedRequest(request: Request, expectedToken: string): boolean {
  const bearer = request.headers.get("Authorization");
  if (bearer === `Bearer ${expectedToken}`) return true;
  const headerToken = request.headers.get("X-Coding-Agent-Token");
  if (headerToken === expectedToken) return true;
  const cookieToken = parseCookie(request.headers.get("Cookie"), AUTH_COOKIE_NAME);
  if (cookieToken === expectedToken) return true;
  return false;
}
```

**Protected route**:
```typescript
if (requiredToken && url.pathname.startsWith("/agents/")) {
  if (!isAuthorizedRequest(request, requiredToken)) {
    return Response.json({ 
      error: "Unauthorized: valid CODING_AGENT_AUTH_TOKEN required" 
    }, { status: 401 });
  }
}
```

**Cookie-based authentication** (writes HttpOnly cookie):
```typescript
if (url.pathname === "/api/auth" && request.method === "POST") {
  if (!requiredToken) {
    return Response.json({ authenticated: true, mode: "open" });
  }
  const body = (await request.json().catch(() => ({}))) as { token?: string };
  if (typeof body.token !== "string" || body.token.trim() !== requiredToken) {
    return Response.json({ error: "Invalid auth token" }, { status: 401 });
  }
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return new Response(JSON.stringify({ authenticated: true, mode: "token" }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${AUTH_COOKIE_NAME}=${encodeURIComponent(requiredToken)}; Path=/; HttpOnly; SameSite=Strict${secure}`
    }
  });
}
```