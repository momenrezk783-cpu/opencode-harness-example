# Optional Linux sandbox add-on

This directory stages the Linux container implementation and safety tests from `momenrezk783-cpu/Opencodemine` (source revision `1cba18fc13c07dfe7a13590cd90bab3454c84792`). It is deliberately isolated from the existing application files: nothing here is imported by `src/server.ts`, and no existing config, dependencies, APIs, tools, or workflows are changed.

## Preserved runtime API

The Durable Object exports `MizanDevSandbox.runCommand(commandValue, incomingFilesValue)`. The safety module exports `validateLinuxCommand`, `normalizeSandboxWorkspacePath`, `shouldSyncWorkspacePath`, and `validateWorkspaceFiles`, along with the same size constants. These signatures follow the Opencodemine implementation.

## Safety and limits

- Network is disabled when the container starts.
- Commands are bounded to 8,000 characters and 20 seconds; captured output is limited to 12,000 characters per stream.
- Workspace sync allows at most 200 UTF-8 text files, 256 KiB per file, and 4 MiB total.
- Common secret files/directories, `.git`, dependencies, and build caches are excluded.
- Container changes are copied back as text files; deletion in the container does not delete the durable workspace file.

## Integration is intentionally opt-in

This repository currently has a different Worker/Durable Object configuration and auth boundary from Opencodemine. The container is not active just by adding these files. To enable it later, review the Cloudflare Containers compatibility/pricing, add the exact `@cloudflare/sandbox` dependency, add a new Durable Object binding/class migration and container image configuration to Wrangler, export the class from the Worker entry point, and install a tool plugin that calls `runCommand`.

Before exposing a command tool, add a verified user identity/authorization check suitable for this app. Do not copy Opencodemine's hard-coded owner email or assume the existing optional bearer-token auth is equivalent to verified identity. Keep the tool private, do not pass credentials into the container, and obtain approval before changing deployment configuration. These integration steps require deliberate edits to existing files and are not performed in this add-only change.

Run the isolated safety tests with:

```sh
node --test mizan-linux-sandbox/test/linux-sandbox-safety.test.js
```
