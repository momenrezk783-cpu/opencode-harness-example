---
title: worker-diff-guard
description: Review a proposed Cloudflare Worker diff against exact current source and flag risky configuration changes.
---

# Worker diff guard

Use only when a proposed change targets a Cloudflare Worker. Obtain exact current deployed source through the project's authorized read-only inspection tool before comparing.

## Required inputs
- Exact Worker name/identity.
- Proposed unified diff.
- Exact current Worker source from the authorized inspection tool.

## Procedure
- If any required input is missing, the diff is malformed, or deleted lines do not match the supplied source, BLOCK and request a regenerated diff.
- Review added lines for bindings, environment variables, secrets, routes, triggers/schedules, compatibility dates, and outbound requests.
- Report risky categories and counts/evidence without exposing credential values.
- Return BLOCK for high-risk or mismatched changes; otherwise return REVIEW when a human decision is needed, and ALLOW only for a valid diff with no flagged risk.
- Never apply the diff, update a Worker, or deploy. A gate result is not approval for execution.
